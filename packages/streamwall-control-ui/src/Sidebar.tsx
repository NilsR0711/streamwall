import { truncate } from 'lodash-es'
import type {
  KeyboardEventHandler,
  MouseEventHandler,
  SubmitEventHandler,
} from 'preact'
import { useCallback, useState } from 'preact/hooks'
import {
  Color,
  idColor,
  isHttpUrl,
  type ContentKind,
  type LocalStreamData,
  type StreamData,
} from 'streamwall-shared'
import { styled } from 'styled-components'
import { type ColorInstance } from './colorTypes.ts'
import { LazyChangeInput } from './LazyChangeInput.tsx'
import { OrientationIndicator } from './OrientationIndicator.tsx'

const StyledId = styled.button<{ $color: ColorInstance }>`
  flex-shrink: 0;
  border: none;
  font-family: var(--font-mono);
  font-weight: 700;
  font-size: 11px;
  letter-spacing: 0.02em;
  background: ${({ $color }) =>
    Color($color).lightness(52).hsl().string() || '#333'};
  color: #0a0d12;
  padding: 4px 0;
  border-radius: var(--r-sm);
  width: 2.6em;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: grab;

  &:disabled {
    cursor: default;
  }
`

const StyledStreamLine = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 8px;
  border-radius: var(--r-sm);
  border: 1px solid transparent;
  font-size: 13px;
  cursor: default;

  &:hover {
    background: var(--surface-2);
    border-color: var(--border);
  }

  & > div {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text);
  }

  svg {
    height: 100%;
  }
`

const StyledFavoriteButton = styled.button<{ $active: boolean }>`
  flex-shrink: 0;
  border: none;
  background: none;
  padding: 0;
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  color: ${({ $active }) => ($active ? '#f5c518' : 'var(--text-dim, #888)')};
`

function StreamLine({
  id,
  row: { label, source, link, notes, city, state, orientation },
  disabled,
  onClickId,
  isFavorite,
  onToggleFavorite,
}: {
  id: string
  row: StreamData
  disabled: boolean
  onClickId: (id: string) => void
  isFavorite: boolean
  onToggleFavorite?: (link: string) => void
}) {
  // Use mousedown instead of click event so a potential destination grid input stays focused.
  // preventDefault keeps the browser from moving focus to the button on press.
  const handleMouseDownId = useCallback<MouseEventHandler<HTMLButtonElement>>(
    (ev) => {
      ev.preventDefault()
      onClickId(id)
    },
    [onClickId, id],
  )
  // Keyboard users get the same action via Enter/Space. preventDefault suppresses
  // the synthetic click the browser would otherwise fire, so activation happens once.
  const handleKeyDownId = useCallback<KeyboardEventHandler<HTMLButtonElement>>(
    (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') {
        return
      }
      ev.preventDefault()
      onClickId(id)
    },
    [onClickId, id],
  )
  const handleToggleFavoriteClick = useCallback<
    MouseEventHandler<HTMLButtonElement>
  >(
    (ev) => {
      ev.stopPropagation()
      onToggleFavorite?.(link)
    },
    [onToggleFavorite, link],
  )
  return (
    <StyledStreamLine>
      <StyledId
        type="button"
        disabled={disabled}
        onMouseDown={disabled ? undefined : handleMouseDownId}
        onKeyDown={disabled ? undefined : handleKeyDownId}
        $color={idColor(id)}
        aria-label={`Add stream ${id} to the wall`}
      >
        {id}
      </StyledId>
      {onToggleFavorite && (
        <StyledFavoriteButton
          type="button"
          className="favorite-star"
          $active={isFavorite}
          onClick={handleToggleFavoriteClick}
          aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
          title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
        >
          {isFavorite ? '★' : '☆'}
        </StyledFavoriteButton>
      )}
      <div>
        {label ? (
          label
        ) : (
          <>
            <strong>{source}</strong>{' '}
            <OrientationIndicator orientation={orientation} />{' '}
            {city ? `(${city} ${state}) ` : ''}
            {/* `link` arrives from an untrusted data source (a TOML file or
             * a polled JSON URL); only render it as a clickable anchor for
             * an http(s) URL, the same guard applied to `releaseUrl`
             * (issue #773/PR #793), otherwise fall back to the same
             * truncated plain text (issue #822). */}
            {isHttpUrl(link) ? (
              <a href={link} target="_blank" rel="noopener noreferrer">
                {truncate(link, { length: 55 })}
              </a>
            ) : (
              truncate(link, { length: 55 })
            )}{' '}
            {notes}
          </>
        )}
      </div>
    </StyledStreamLine>
  )
}

export function StreamList({
  rows,
  disabled,
  onClickId,
  favorites,
  onToggleFavorite,
}: {
  rows: StreamData[]
  disabled: boolean
  onClickId: (id: string) => void
  favorites: ReadonlySet<string>
  onToggleFavorite?: (link: string) => void
}) {
  return rows.map((row) => (
    <StreamLine
      key={row._id}
      id={row._id}
      row={row}
      disabled={disabled}
      onClickId={onClickId}
      isFavorite={favorites.has(row.link)}
      onToggleFavorite={onToggleFavorite}
    />
  ))
}

export function CustomStreamInput({
  onChange,
  onDelete,
  ...props
}: {
  onChange: (link: string, data: LocalStreamData) => void
  onDelete: (link: string) => void
} & LocalStreamData) {
  const handleChangeLabel = useCallback(
    (value: string) => {
      onChange(props.link, { ...props, label: value })
    },
    [onChange, props],
  )

  const handleDeleteClick = useCallback(() => {
    onDelete(props.link)
  }, [onDelete, props.link])

  return (
    <div>
      <LazyChangeInput
        aria-label="Custom stream label"
        value={props.label ?? ''}
        onChange={handleChangeLabel}
        placeholder="Label (optional)"
      />{' '}
      {/* Same untrusted-scheme guard as StreamLine above (issue #822). */}
      {isHttpUrl(props.link) ? (
        <a href={props.link} target="_blank" rel="noopener noreferrer">
          {props.link}
        </a>
      ) : (
        props.link
      )}{' '}
      <span>({props.kind})</span>{' '}
      <button
        aria-label={`Delete custom stream ${props.label || props.link}`}
        onClick={handleDeleteClick}
      >
        x
      </button>
    </div>
  )
}

export function CreateCustomStreamInput({
  onCreate,
}: {
  onCreate: (link: string, data: LocalStreamData) => void
}) {
  const [link, setLink] = useState('')
  const [kind, setKind] = useState<ContentKind>('video')
  const [label, setLabel] = useState('')
  const handleSubmit = useCallback<SubmitEventHandler<HTMLFormElement>>(
    (ev) => {
      ev.preventDefault()
      onCreate(link, { link, kind, label })
      setLink('')
      setKind('video')
      setLabel('')
    },
    [onCreate, link, kind, label],
  )
  return (
    <form onSubmit={handleSubmit}>
      <input
        aria-label="Stream URL"
        value={link}
        onChange={(ev) => setLink(ev.currentTarget.value)}
        placeholder="https://..."
      />
      <select
        aria-label="Stream type"
        onChange={(ev) => setKind(ev.currentTarget.value as ContentKind)}
        value={kind}
      >
        <option value="video">video</option>
        <option value="audio">audio</option>
        <option value="web">web</option>
        <option value="overlay">overlay</option>
        <option value="background">background</option>
      </select>
      <input
        aria-label="Stream label"
        value={label}
        onChange={(ev) => setLabel(ev.currentTarget.value)}
        placeholder="Label (optional)"
      />
      <button type="submit">add stream</button>
    </form>
  )
}
