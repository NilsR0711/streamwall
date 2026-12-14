import assert from 'assert'
import {
  BrowserWindow,
  Event as ElectronEvent,
  ipcMain,
  screen,
  WebContents,
  WebContentsView,
} from 'electron'
import EventEmitter from 'events'
import path from 'path'
import {
  asViewId,
  boxesFromViewContentMap,
  CellIdx,
  computeBoxRect,
  ContentDisplayOptions,
  StreamData,
  StreamList,
  StreamwallState,
  StreamWindowConfig,
  ViewContentMap,
  ViewId,
  ViewState,
} from 'streamwall-shared'
import { createActor, EventFrom, SnapshotFrom } from 'xstate'
import { devServerAllowedOrigins, loadHTML, rendererPageURL } from './loadHTML'
import log from './logger'
import { secureAppWindow, secureStreamView } from './navigationSecurity'
import {
  allocateLayerPartition,
  allocateViewPartition,
  hardenSession,
} from './partitions'
import { planViewLayout, type ViewCandidate } from './viewLayoutPlan'
import viewStateMachine, {
  DEFAULT_RETRY_CONFIG,
  RetryConfig,
  ViewActor,
  type DesiredAudio,
} from './viewStateMachine'
import { resolveWindowPlacement } from './windowPlacement'

/**
 * How many blocked-URL reports are held for an overlay renderer that has not
 * announced itself yet. The reports come from whatever the layers are framing,
 * so the queue cannot be unbounded.
 */
export const MAX_PENDING_BLOCKED_URLS = 20

function getDisplayOptions(stream: StreamData): ContentDisplayOptions {
  if (!stream) {
    return {}
  }
  const { rotation } = stream
  return { rotation }
}

/**
 * One box of the requested wall layout, as produced by
 * `boxesFromViewContentMap`: its grid geometry, the cells it covers and the
 * content it asks for.
 */
type LayoutBox = ReturnType<typeof boxesFromViewContentMap>[number]

export interface StreamWindowEventMap {
  load: []
  close: [ElectronEvent]
  state: [ViewState[]]
  resize: []
  /**
   * A URL one of the layer sessions refused, on its way to the broadcast
   * state so the control UI can name it too (#797). Fired for every refusal,
   * independently of the wall's own notice: the operator who typed the link
   * may be on another machine with no view of the wall at all.
   */
  blockedURL: [string]
}

export default class StreamWindow extends EventEmitter<StreamWindowEventMap> {
  config: StreamWindowConfig
  retryConfig: RetryConfig
  // Whether a parked (hidden) view also has its underlying media playback
  // paused, instead of being kept fully live off-screen. Optional (issue
  // #374): trades the parked view's instant-resume smoothness for lower
  // CPU/network usage while it's hidden behind a fullscreen expansion.
  pauseParkedViews: boolean
  win: BrowserWindow
  backgroundView: WebContentsView
  overlayView: WebContentsView
  views: Map<ViewId, ViewActor>
  // Actors temporarily excluded from `views` (and therefore from
  // `emitState()`) while a fullscreen expansion hides them behind the
  // expanded view, kept alive instead of torn down so a later collapse can
  // reposition them without a reload (issue #369). Populated by `setViews`
  // when called with `{ parkUnused: true }`; cleared and re-considered as
  // reuse candidates on every subsequent `setViews` call.
  parkedViews: Map<ViewId, ViewActor>
  // The audio state each parked view had when it was parked, to be restored
  // once it is displayed again. A parked view is invisible, so it is always
  // silenced while hidden (issue #740); this is the desire to put back, kept
  // up to date by `setListeningView` so a selection made during the expansion
  // wins over the pre-park state. Keyed and cleared exactly like
  // `parkedViews`.
  parkedAudio: Map<ViewId, DesiredAudio>
  // Routes IPC messages from a specific WebContentsView back to whichever
  // actor owns it. Keyed by live `webContents.id`, unlike `views` (keyed by
  // each actor's stable `context.id`, fixed at creation): once a content swap
  // (see viewStateMachine's `running.swap`) promotes a preloaded view to be
  // an actor's current one, that view's webContents.id generally differs
  // from the actor's original `context.id`, so routing needs its own map.
  viewsByWebContentsId: Map<number, ViewActor>
  // Teardown thunks for every ipcMain handler/listener registered by
  // `setupIpcHandlers`. `ipcMain` is a process-global singleton and
  // `ipcMain.handle` throws on duplicate channel registration, so these are
  // used by `dispose()` to release the channels when this window goes away
  // (otherwise constructing a second StreamWindow -- e.g. a future
  // recreate-on-config-reload path -- would crash). Filled in the constructor.
  private ipcTeardowns: Array<() => void> = []

  // Whether the overlay renderer has announced itself, and what the SSRF guard
  // refused before it did (#790).
  private overlayLoaded = false
  private pendingBlockedURLs: string[] = []
  // Set by `dispose()`: the per-partition `webRequest` listener the guard
  // installs outlives this window, so the reporter must stop reaching back into
  // a torn-down one.
  private disposed = false

  constructor(
    config: StreamWindowConfig,
    retryConfig: RetryConfig = DEFAULT_RETRY_CONFIG,
    pauseParkedViews = false,
  ) {
    super()
    this.config = config
    this.retryConfig = retryConfig
    this.pauseParkedViews = pauseParkedViews
    this.views = new Map()
    this.parkedViews = new Map()
    this.parkedAudio = new Map()
    this.viewsByWebContentsId = new Map()

    // Sequenced setup: the window must exist before the layer views can be
    // added to it, and both layers must exist before the IPC handlers that
    // reference them are registered.
    this.win = this.createWallWindow()
    this.backgroundView = this.createLayerView('background', {
      preload: path.join(__dirname, 'layerPreload.cjs'),
    })
    this.overlayView = this.createLayerView('overlay', {
      contextIsolation: true,
      preload: path.join(__dirname, 'layerPreload.cjs'),
    })
    this.setupIpcHandlers()
  }

  /**
   * Creates the wall's BrowserWindow on the configured display and wires its
   * lifecycle events (close, first show, resize) to this StreamWindow.
   */
  private createWallWindow(): BrowserWindow {
    const {
      width,
      height,
      x,
      y,
      frameless,
      fullscreen,
      display,
      backgroundColor,
    } = this.config
    // Resolve which monitor and geometry to open on. Done here (not at config
    // parse time) because the display list only exists once Electron is ready.
    const { placement, warning } = resolveWindowPlacement(
      { x, y, width, height, display, fullscreen },
      screen.getAllDisplays(),
    )
    if (warning) {
      console.warn(warning)
    }
    const win = new BrowserWindow({
      title: 'Streamwall',
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height,
      fullscreen: placement.fullscreen,
      frame: !frameless,
      backgroundColor,
      useContentSize: true,
      show: false,
    })
    win.removeMenu()
    win.loadURL('about:blank')
    win.on('close', (event) => this.emit('close', event))

    win.once('ready-to-show', () => {
      win.show()
    })

    // Keep the wall responsive: when the window is resized / maximized /
    // fullscreened, rescale the background, overlay and stream views to fill
    // the new content area.
    win.on('resize', () => this.handleResize())

    return win
  }

  /**
   * Creates one of the two transparent full-window chrome layers (the
   * background and the overlay), sizes it to the configured wall dimensions
   * and loads its HTML entry point.
   *
   * The layer renders the app's own page, but that page embeds
   * operator-supplied overlay/background URLs in iframes -- so it gets the same
   * treatment as a stream view: its own unique ephemeral partition, hardened
   * with the SSRF request guard and permission denial. Left in Electron's
   * default session it would reach the network with neither, and would share
   * cookies and cache on disk with the control window (#733).
   *
   * It is pinned to its own page for the same reason the control window is
   * (#732/#776): the layer holds the `streamwallLayer` bridge, whose `layer:*`
   * IPC guards compare `ev.sender` against this very webContents and would keep
   * passing after a navigation. Unlike the control window it gets no
   * `openExternal`: nobody is sitting at the wall to receive a browser tab.
   */
  private createLayerView(
    page: 'background' | 'overlay',
    webPreferences: Electron.WebPreferences,
  ): WebContentsView {
    const { width, height } = this.config
    const layerView = new WebContentsView({
      webPreferences: {
        ...webPreferences,
        partition: allocateLayerPartition(),
      },
    })
    secureAppWindow(layerView.webContents, {
      appPageURL: () => rendererPageURL(page),
      openExternal: null,
      allowSubframeNavigation: true,
    })
    hardenSession(layerView.webContents.session, {
      allowedOrigins: devServerAllowedOrigins(),
      // Unlike a stream view, a layer has no `did-fail-load` surface -- and a
      // cancelled load inside one of its iframes would not reach one anyway --
      // so a blocked URL would just go blank (#790).
      //
      // Both layers report into the overlay, which is the only child the stream
      // views are never stacked on top of: a notice drawn on the background
      // layer would sit underneath the wall's tiles and be invisible on any
      // populated grid. Only the URL crosses IPC -- the guard's per-request
      // reason already embeds it, and it refuses for one reason (the address is
      // not a public one), which the overlay states once. The full wording
      // stays in the main log.
      onBlocked: (url) => this.reportBlockedURL(url),
    })
    layerView.setBackgroundColor('#0000')
    this.win.contentView.addChildView(layerView)
    layerView.setBounds({
      x: 0,
      y: 0,
      width,
      height,
    })
    // A superseded load rejects with ERR_ABORTED; log it so it leaves a
    // breadcrumb instead of an unhandled promise rejection (issue #392/#626).
    loadHTML(layerView.webContents, page).catch((err) => {
      log.warn('error loading chrome layer', page, err)
    })
    return layerView
  }

  /**
   * Tells the overlay layer that a session refused a URL, so the wall can say
   * so instead of just going blank (#790).
   *
   * Held until the overlay has announced itself with `layer:load`: the two
   * layers load concurrently, and the background layer -- created first, with
   * the lighter bundle -- can have its iframe refused while the overlay's
   * renderer has no listener yet, which would drop the report and leave exactly
   * the blank layer this exists to explain. Bounded, because the reports come
   * from whatever the layers are framing.
   */
  private reportBlockedURL(url: string) {
    if (this.disposed) {
      return
    }
    // Two audiences, two transports, neither allowed to lose its notice to the
    // other's failure -- so each is guarded. `webContents.send` can throw on a
    // renderer that is going away without `isDestroyed()` having caught up,
    // and the `blockedURL` listener synchronously runs the whole state
    // broadcast (uplink included). Whatever escapes either would otherwise
    // land in the request guard's own catch as a single log line.
    try {
      if (this.overlayLoaded) {
        this.sendBlockedURL(url)
      } else if (this.pendingBlockedURLs.length < MAX_PENDING_BLOCKED_URLS) {
        // Drops the newcomer rather than the oldest, so a layer page issuing a
        // stream of refused requests cannot push the operator's own refused
        // link out of the queue before the overlay is listening.
        this.pendingBlockedURLs.push(url)
      }
    } catch (err) {
      log.warn('error reporting blocked layer URL to the wall', err)
    }
    // The control UI's copy of the report (#797) is announced even while the
    // overlay renderer has not come up, which gates the delivery above.
    try {
      this.emit('blockedURL', url)
    } catch (err) {
      log.warn('error reporting blocked layer URL to the control UI', err)
    }
  }

  private sendBlockedURL(url: string) {
    const { webContents } = this.overlayView
    // May already be gone during window teardown.
    if (webContents.isDestroyed()) {
      return
    }
    webContents.send('layer:blocked-url', url)
  }

  /**
   * Registers an `ipcMain.handle` invoke handler and records how to remove it
   * again, so `dispose()` can release the (process-global) channel.
   */
  private registerIpcHandle(
    channel: string,
    listener: Parameters<typeof ipcMain.handle>[1],
  ) {
    ipcMain.handle(channel, listener)
    this.ipcTeardowns.push(() => ipcMain.removeHandler(channel))
  }

  /**
   * Registers an `ipcMain.on` event listener and records how to remove it
   * again (by the exact listener reference), so `dispose()` can detach it.
   */
  private registerIpcOn(
    channel: string,
    listener: Parameters<typeof ipcMain.on>[1],
  ) {
    ipcMain.on(channel, listener)
    this.ipcTeardowns.push(() => ipcMain.removeListener(channel, listener))
  }

  /**
   * Registers the main-process IPC handlers: the chrome layers' load
   * notification, and the per-view messages routed back to the owning actor
   * via `viewsByWebContentsId`. Every registration is recorded so `dispose()`
   * can tear it down -- `ipcMain` is a process-global singleton and
   * `ipcMain.handle` throws on duplicate channel registration.
   */
  private setupIpcHandlers() {
    this.registerIpcHandle('layer:load', (ev) => {
      if (
        ev.sender !== this.backgroundView.webContents &&
        ev.sender !== this.overlayView.webContents
      ) {
        return
      }
      if (ev.sender === this.overlayView.webContents) {
        // The overlay is listening now, so anything refused while it was still
        // loading can be delivered (#790).
        this.overlayLoaded = true
        const pending = this.pendingBlockedURLs
        this.pendingBlockedURLs = []
        for (const url of pending) {
          this.sendBlockedURL(url)
        }
      }
      this.emit('load')
    })

    // Whether this IPC message came from the view an actor is currently
    // preloading in the background (see viewStateMachine's `running.swap`),
    // as opposed to the one it's actively displaying -- so the two can be
    // routed to distinct events instead of being conflated.
    const isFromNextView = (actor: ViewActor, senderId: number) =>
      actor.getSnapshot().context.next?.view.webContents.id === senderId

    this.registerIpcHandle('view-init', async (ev) => {
      const view = this.viewsByWebContentsId.get(ev.sender.id)
      if (!view) {
        return
      }
      const { content, options, volume, desiredPaused } =
        view.getSnapshot().context
      view.send({
        type: isFromNextView(view, ev.sender.id)
          ? 'NEXT_VIEW_INIT'
          : 'VIEW_INIT',
      })
      // The desired paused state rides along so a fresh view -- in
      // particular a background preload for a parked (paused) cell --
      // initializes paused instead of playing until the post-swap 'pause'
      // IPC arrives (issue #658).
      return { content, options, volume, paused: desiredPaused }
    })
    this.registerIpcOn('view-loaded', (ev) => {
      const view = this.viewsByWebContentsId.get(ev.sender.id)
      if (!view) {
        return
      }
      view.send({
        type: isFromNextView(view, ev.sender.id)
          ? 'NEXT_VIEW_LOADED'
          : 'VIEW_LOADED',
      })
    })
    this.registerIpcOn('view-stalled', (ev) => {
      this.viewsByWebContentsId.get(ev.sender.id)?.send({
        type: 'VIEW_STALLED',
      })
    })
    this.registerIpcOn('view-info', (ev, { info }) => {
      this.viewsByWebContentsId.get(ev.sender.id)?.send({
        type: 'VIEW_INFO',
        info,
      })
    })
    this.registerIpcOn('view-error', (ev, { error }) => {
      const view = this.viewsByWebContentsId.get(ev.sender.id)
      if (!view) {
        return
      }
      view.send({
        type: isFromNextView(view, ev.sender.id)
          ? 'NEXT_VIEW_ERROR'
          : 'VIEW_ERROR',
        error,
      })
    })
    this.registerIpcOn('devtools-overlay', (ev) => {
      // `ipcMain` is process-global, so without this check any renderer in
      // the process -- including a compromised media view loading
      // operator-supplied remote content -- could force the overlay's
      // DevTools open. Only the overlay's own preload legitimately sends
      // this channel (issue #764, same bug class as #736).
      if (ev.sender !== this.overlayView.webContents) {
        return
      }
      // The handler outlives the window, so the overlay's webContents may
      // already be gone by the time this fires; opening devtools on a
      // destroyed webContents throws.
      const { webContents } = this.overlayView
      if (webContents.isDestroyed()) {
        return
      }
      webContents.openDevTools()
    })
  }

  /**
   * Releases every process-global `ipcMain` handler/listener registered in the
   * constructor. Must be called before this window is discarded so a later
   * StreamWindow can register the same channels again (`ipcMain.handle` throws
   * on a duplicate `layer:load`/`view-init` registration otherwise).
   * Idempotent: calling it twice is a no-op.
   */
  dispose() {
    this.disposed = true
    this.pendingBlockedURLs = []
    for (const teardown of this.ipcTeardowns) {
      teardown()
    }
    this.ipcTeardowns = []
  }

  handleResize() {
    const [width, height] = this.win.getContentSize()
    if (width === this.config.width && height === this.config.height) {
      return
    }
    this.config.width = width
    this.config.height = height
    this.backgroundView.setBounds({ x: 0, y: 0, width, height })
    this.overlayView.setBounds({ x: 0, y: 0, width, height })
    // Let the main process re-layout the stream views and rebroadcast state
    // (config is shared by reference, so the overlay gets the new dimensions).
    this.emit('resize')
  }

  /**
   * Creates a bare WebContentsView + its dedicated hidden host window (used
   * while the view is loading, before it's positioned in the wall), with no
   * actor/routing attached yet. Shared by `createView()` (the initial view
   * for a new cell) and `createNextView` (a preloaded view for a content swap
   * on an already-running cell -- see viewStateMachine's `running.swap`).
   */
  private createRawView(): {
    view: WebContentsView
    offscreenWin: BrowserWindow
  } {
    const {
      config: { width, height, backgroundColor },
    } = this
    // Give every view its own unique, ephemeral partition so that streams can
    // not share cookies/localStorage/cache with each other, the browse window,
    // or anything persisted to disk.
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'mediaPreload.cjs'),
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false,
        partition: allocateViewPartition(),
      },
    })
    hardenSession(view.webContents.session, {
      allowedOrigins: devServerAllowedOrigins(),
    })
    view.setBackgroundColor(backgroundColor)

    // Lock the view to its stream URL: deny popups and block navigation/redirect
    // escapes while still allowing the page to reload itself.
    secureStreamView(view.webContents)

    // Hidden window used for loading the view before it's positioned in the wall.
    const offscreenWin = new BrowserWindow({
      width,
      height,
      show: false,
    })

    return { view, offscreenWin }
  }

  /**
   * Wires up routing/failure-reporting for a view created by
   * `createRawView()` so it's addressable by `viewsByWebContentsId` and its
   * load failures reach the given actor as the right event. Split out from
   * `createRawView()` because it needs the actor, which doesn't exist yet
   * when the very first view for a new cell is created.
   */
  private registerView(view: WebContentsView, actor: ViewActor) {
    const viewId = view.webContents.id
    this.viewsByWebContentsId.set(viewId, actor)

    // Surface main-frame load failures (e.g. ERR_NAME_NOT_RESOLVED) as view
    // errors so the state machine leaves the loading state instead of hanging.
    // loadPage intentionally does not await loadURL — awaiting would delay the
    // navigate->waitForInit transition past the preload's early VIEW_INIT and
    // hang every view — so failures are reported here instead.
    view.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
        // -3 is ERR_ABORTED: superseded navigation or self-reload, not a failure.
        if (!isMainFrame || errorCode === -3) {
          return
        }
        const error = new Error(
          `Failed to load (${errorCode}): ${errorDescription}`,
        )
        const { context } = actor.getSnapshot()
        if (context.next?.view.webContents.id === viewId) {
          actor.send({ type: 'NEXT_VIEW_ERROR', error })
        } else if (context.view.webContents.id === viewId) {
          // Otherwise this view has since been retired (e.g. a swap promoted
          // a different one to current) -- ignore the stale event.
          actor.send({ type: 'VIEW_ERROR', error })
        }
      },
    )
  }

  /** Tears down a view + host window created by `createRawView()`. */
  private disposeRawView(view: WebContentsView, offscreenWin: BrowserWindow) {
    this.viewsByWebContentsId.delete(view.webContents.id)
    offscreenWin.contentView.removeChildView(view)
    this.win.contentView.removeChildView(view)
    view.webContents.close()
    offscreenWin.destroy()
  }

  /**
   * Moves a running actor's view off the visible wall onto its own offscreen
   * host window. Used to keep a non-focused view alive (rather than torn
   * down) across a fullscreen expansion: `setViews`' own matchers can then
   * find it again on collapse and `displayPlannedViews` un-parks it, instead
   * of recreating it from scratch (issue #369).
   *
   * The re-parenting is done by the actor itself, via PARK, rather than
   * behind its back: parking leaves `pos` and `content` untouched, so the
   * collapse's DISPLAY re-sends exactly what the cell already had and its
   * `contentPosUnchanged` branch is a noop. Only the actor's own `parked`
   * flag can tell a detached view apart from an attached one, which is what
   * both the un-parking UNPARK and `performSwap` rely on (issue #816).
   */
  private hideView(
    actor: ViewActor,
    previouslyParkedAudio: Map<ViewId, DesiredAudio>,
  ) {
    const { id } = actor.getSnapshot().context
    actor.send({ type: 'PARK' })
    // A parked view is entirely invisible, so it must be inaudible too:
    // before #369 these views were destroyed, which silenced them as a side
    // effect, and leaving one audible means a stream the operator cannot see
    // (and, once another tile is selected to listen to, cannot silence) keeps
    // playing over the expansion (issue #740). Unmuting is deferred until the
    // view is displayed again -- see `displayPlannedViews`.
    //
    // The state to restore comes from the previous park whenever there was
    // one: every state-doc change during an expansion re-runs `setViews` with
    // `parkUnused`, re-parking an already-parked view, and by then its own
    // `desiredAudio` is the muted state the first park imposed -- re-deriving
    // from it would strand the view silent for good.
    const desiredAudio =
      previouslyParkedAudio.get(id) ?? actor.getSnapshot().context.desiredAudio
    this.parkedAudio.set(id, desiredAudio)
    // `background` is the "keep listening even when another tile is selected"
    // mode and deliberately ignores MUTE (see viewStateMachine's `audio`
    // region), so silencing it takes UNBACKGROUND. Both are idempotent, so a
    // repeated park is harmless.
    actor.send({
      type: desiredAudio === 'background' ? 'UNBACKGROUND' : 'MUTE',
    })
    if (this.pauseParkedViews) {
      actor.send({ type: 'PAUSE' })
    }
  }

  createView() {
    const { win } = this
    assert(win != null, 'Window must be initialized')

    const { view, offscreenWin } = this.createRawView()
    // The actor's stable identity for its whole lifetime (issue #397), which
    // is why it is a `ViewId` rather than a plain cell-sized number (#507).
    const viewId = asViewId(view.webContents.id)

    // Forward-declared: `createNextView` closes over `actor` but must be
    // built before `createActor()` returns it, since it's part of that same
    // call's `input`. Assigned exactly once, right below.
    // eslint-disable-next-line prefer-const
    let actor!: ViewActor
    const createNextView = () => {
      const next = this.createRawView()
      this.registerView(next.view, actor)
      return next
    }

    actor = createActor(viewStateMachine, {
      input: {
        id: viewId,
        view,
        win,
        offscreenWin,
        retry: this.retryConfig,
        createNextView,
        disposeView: (v: WebContentsView, w: BrowserWindow) =>
          this.disposeRawView(v, w),
      },
    })
    this.registerView(view, actor)

    let lastSnapshot: SnapshotFrom<typeof viewStateMachine> | undefined
    actor.subscribe((snapshot) => {
      if (snapshot === lastSnapshot) {
        return
      }
      lastSnapshot = snapshot
      this.emitState()
    })

    actor.start()

    return actor
  }

  emitState() {
    const states = Array.from(this.views.values(), (actor) => {
      const { value, context } = actor.getSnapshot()
      return {
        state: value,
        context: {
          id: context.id,
          content: context.content,
          info: context.info,
          pos: context.pos,
          error: context.error,
          volume: context.volume,
        },
      } satisfies ViewState
    })
    this.emit('state', states)
  }

  /**
   * Reconfigures the grid dimensions at runtime. The actual re-layout happens on
   * the next `setViews()` call (driven by the server after it remaps the views
   * state), which reads `cols`/`rows` from `this.config`.
   *
   * Mutates `this.config` in place rather than replacing it: the main process
   * shares a single config object across `streamWindow.config`,
   * `clientState.config` and the resize pipeline (`handleResize` likewise
   * mutates it in place). Replacing the object would detach those references and
   * leave the overlay/control grid drawing stale dimensions after the next
   * resize.
   */
  setGridSize(cols: number, rows: number) {
    this.config.cols = cols
    this.config.rows = rows
  }

  /**
   * Describes every actor eligible for reuse by the next `setViews` call, in
   * the priority order `planViewLayout` resolves ties by: live views first,
   * then views parked by a previous `parkUnused` call -- which are reuse
   * candidates too, so a fullscreen collapse can find and reposition them
   * instead of creating new ones (issue #369).
   */
  private reuseCandidates(): Array<ViewCandidate<ViewActor>> {
    return [...this.views.values(), ...this.parkedViews.values()].map(
      (view) => {
        const snapshot = view.getSnapshot()
        return {
          view,
          content: snapshot.context.content,
          spaces: snapshot.context.pos?.spaces,
          isRunning: snapshot.matches({ displaying: 'running' }),
        }
      },
    )
  }

  /**
   * Applies the reuse/creation half of a layout plan: positions each assigned
   * actor in its box and returns the new `views` map. Any actor whose box
   * turns out to be unusable (no content, or a URL missing from `streams`) is
   * added to `unusedViews` so the caller's teardown pass reclaims it --
   * dropping the reference outright would leak the actor, its
   * WebContentsView and its offscreen BrowserWindow permanently.
   */
  private displayPlannedViews(
    viewsToDisplay: Array<{ box: LayoutBox; view: ViewActor }>,
    streams: StreamList,
    previouslyParkedAudio: Map<ViewId, DesiredAudio>,
    unusedViews: Set<ViewActor>,
  ): Map<ViewId, ViewActor> {
    const { width, height, cols, rows } = this.config
    const newViews = new Map<ViewId, ViewActor>()
    for (const { box, view } of viewsToDisplay) {
      const { content, spaces } = box
      if (!content) {
        unusedViews.add(view)
        continue
      }

      const stream = streams.byURL?.get(content.url)
      if (!stream) {
        unusedViews.add(view)
        continue
      }

      const pos = {
        ...computeBoxRect(cols, rows, width, height, box),
        spaces,
      }

      view.send({ type: 'DISPLAY', pos, content })
      // Put a parked view back on the wall. The DISPLAY above cannot do it:
      // on a collapse it carries the pos/content the cell already had, so the
      // machine's `contentPosUnchanged` branch runs no actions (issue #816).
      // Harmless for a view that was never parked -- the machine ignores
      // UNPARK unless it is actually parked.
      view.send({ type: 'UNPARK' })
      view.send({ type: 'OPTIONS', options: getDisplayOptions(stream) })
      const viewId = view.getSnapshot().context.id
      if (previouslyParkedAudio.has(viewId)) {
        // Un-parking: put back the audio state the view had when it was
        // parked, or whichever one was selected for it in the meantime
        // (issue #740). Nothing to send for `muted` -- parking already left
        // it that way.
        const desiredAudio = previouslyParkedAudio.get(viewId)
        if (desiredAudio === 'listening') {
          view.send({ type: 'UNMUTE' })
        } else if (desiredAudio === 'background') {
          view.send({ type: 'BACKGROUND' })
        }
        if (this.pauseParkedViews) {
          view.send({ type: 'RESUME' })
        }
      }
      newViews.set(viewId, view)
    }
    return newViews
  }

  /**
   * Applies the leftover half of a layout plan: every actor no box claimed is
   * either parked (kept alive but hidden, see `hideView` and the
   * `parkedViews` field) or stopped and fully disposed.
   */
  private retireUnusedViews(
    unusedViews: Set<ViewActor>,
    parkUnused: boolean,
    previouslyParkedAudio: Map<ViewId, DesiredAudio>,
  ) {
    for (const view of unusedViews) {
      if (parkUnused) {
        this.hideView(view, previouslyParkedAudio)
        this.parkedViews.set(view.getSnapshot().context.id, view)
        continue
      }
      view.stop()
      const {
        view: contentView,
        offscreenWin,
        next,
        disposeView,
      } = view.getSnapshot().context
      disposeView(contentView, offscreenWin)
      // A preload can still be in flight for a cell being torn down entirely
      // (as opposed to just interrupted -- see viewStateMachine's `running.
      // exit` -- this covers the case where the whole actor is discarded);
      // dispose it too so its WebContentsView/offscreen window don't leak.
      if (next) {
        disposeView(next.view, next.offscreenWin)
      }
    }
  }

  setViews(
    viewContentMap: ViewContentMap,
    streams: StreamList,
    { parkUnused = false }: { parkUnused?: boolean } = {},
  ) {
    const { cols, rows } = this.config
    const boxes = boxesFromViewContentMap(cols, rows, viewContentMap)

    // Snapshot which actors were parked coming into this call, along with the
    // audio state to restore for them, so a view matched back into a box below
    // can be told to resume playback (issue #374) and to become audible again
    // (issue #740). `this.parkedViews`/`this.parkedAudio` themselves are
    // cleared right after and repopulated with whatever is still unused once
    // this call is done.
    const previouslyParkedAudio = new Map(this.parkedAudio)

    // Decide reuse vs. teardown vs. creation up front, then just execute it.
    const plan = planViewLayout(boxes, this.reuseCandidates())
    this.parkedViews.clear()
    this.parkedAudio.clear()

    const unusedViews = new Set(plan.unusedViews)
    const viewsToDisplay = [
      ...plan.reused,
      ...plan.unmatchedBoxes.map((box) => ({ box, view: this.createView() })),
    ]

    const newViews = this.displayPlannedViews(
      viewsToDisplay,
      streams,
      previouslyParkedAudio,
      unusedViews,
    )
    this.retireUnusedViews(unusedViews, parkUnused, previouslyParkedAudio)
    this.views = newViews
    this.emitState()
  }

  setListeningView(viewId: ViewId | null) {
    // Address the listening view by its stable id, not by grid cell, so a
    // concurrent resize can't redirect "listen" to whatever tile now sits at
    // an index (issue #397). `this.views` is keyed by each actor's stable
    // `context.id`, so the map key is that id.
    for (const [id, view] of this.views) {
      const snapshot = view.getSnapshot()
      if (!snapshot.matches('displaying')) {
        continue
      }
      const isSelectedView = viewId != null && id === viewId
      view.send({ type: isSelectedView ? 'UNMUTE' : 'MUTE' })
    }
    // Parked views are hidden behind a fullscreen expansion and stay silent
    // for as long as they are (issue #740), so a selection cannot reach them
    // now -- record it instead, and `displayPlannedViews` applies it when the
    // view comes back. A `background` view keeps that mode here for the same
    // reason its live counterpart above ignores MUTE.
    for (const [id, desiredAudio] of this.parkedAudio) {
      if (desiredAudio === 'background') {
        continue
      }
      this.parkedAudio.set(
        id,
        viewId != null && id === viewId ? 'listening' : 'muted',
      )
    }
  }

  findViewById(viewId: ViewId) {
    // O(1) lookup by stable id: `this.views` is keyed by each actor's
    // creation-time `context.id`, which survives grid resizes and remaps
    // (issue #397), unlike a grid cell index.
    return this.views.get(viewId)
  }

  sendViewEvent(viewId: ViewId, event: EventFrom<typeof viewStateMachine>) {
    const view = this.findViewById(viewId)
    if (view) {
      view.send(event)
    }
  }

  /**
   * The top-left grid cell the view with `viewId` currently occupies, or null
   * when it has no placement or no such view exists. Translates a stable view
   * id into the cell-based `fullscreenViewIdx` the layout state still keys on
   * (issue #397), resolved against the live layout so a resize racing the
   * command can't select the wrong cell.
   */
  getViewAnchorIdx(viewId: ViewId): CellIdx | null {
    return (
      this.findViewById(viewId)?.getSnapshot().context.pos?.spaces[0] ?? null
    )
  }

  setViewBackgroundListening(viewId: ViewId, listening: boolean) {
    this.sendViewEvent(viewId, {
      type: listening ? 'BACKGROUND' : 'UNBACKGROUND',
    })
  }

  setViewBlurred(viewId: ViewId, blurred: boolean) {
    this.sendViewEvent(viewId, { type: blurred ? 'BLUR' : 'UNBLUR' })
  }

  setViewVolume(viewId: ViewId, volume: number) {
    this.sendViewEvent(viewId, { type: 'SET_VOLUME', volume })
  }

  reloadView(viewId: ViewId) {
    this.sendViewEvent(viewId, { type: 'RELOAD' })
  }

  openDevTools(viewId: ViewId, inWebContents: WebContents) {
    this.sendViewEvent(viewId, { type: 'DEVTOOLS', inWebContents })
  }

  onState(state: StreamwallState) {
    // A layer's webContents may already be gone during window teardown (or a
    // future recreate flow); sending to a destroyed webContents throws. Same
    // guard as the `devtools-overlay` handler (issue #651).
    for (const layerView of [this.overlayView, this.backgroundView]) {
      const { webContents } = layerView
      if (!webContents.isDestroyed()) {
        webContents.send('state', state)
      }
    }

    for (const view of this.views.values()) {
      const { content } = view.getSnapshot().context
      if (!content) {
        continue
      }

      const { url } = content
      const stream = state.streams.byURL?.get(url)
      if (stream) {
        view.send({
          type: 'OPTIONS',
          options: getDisplayOptions(stream),
        })
      }
    }
  }
}
