import type {
  FocusEventHandler,
  InputEventHandler,
  KeyboardEventHandler,
  PartialInputHTMLAttributes,
} from 'preact'
import { useCallback, useState } from 'preact/hooks'

// An input that maintains local edits and fires onChange after blur (like a non-React input does), or optionally on every edit if isEager is set.
export function LazyChangeInput({
  value = '',
  onChange,
  isEager = false,
  onFocus: onFocusProp,
  onBlur: onBlurProp,
  onKeyDown: onKeyDownProp,
  ...props
}: {
  value: string
  isEager?: boolean
  onChange: (value: string) => void
} & Omit<
  PartialInputHTMLAttributes<HTMLInputElement>,
  // Preact 11 types `type`/`role` as a discriminated union on <input>, which
  // a spread of loose props cannot satisfy; no caller sets either.
  'onChange' | 'type' | 'role'
>) {
  const [editingValue, setEditingValue] = useState<string>()
  const handleFocus = useCallback<FocusEventHandler<HTMLInputElement>>(
    (ev) => {
      if (ev.target instanceof HTMLInputElement) {
        setEditingValue(ev.target.value)
      }
      onFocusProp?.(ev)
    },
    [onFocusProp],
  )

  const commitEdit = useCallback(() => {
    if (!isEager && editingValue !== undefined) {
      onChange(editingValue)
    }
    setEditingValue(undefined)
  }, [editingValue, isEager, onChange])

  const handleBlur = useCallback<FocusEventHandler<HTMLInputElement>>(
    (ev) => {
      commitEdit()
      onBlurProp?.(ev)
    },
    [commitEdit, onBlurProp],
  )

  const handleKeyDown = useCallback<KeyboardEventHandler<HTMLInputElement>>(
    (ev) => {
      if (ev.key === 'Enter') {
        commitEdit()
      }
      onKeyDownProp?.(ev)
    },
    [commitEdit, onKeyDownProp],
  )

  const handleChange = useCallback<InputEventHandler<HTMLInputElement>>(
    (ev) => {
      const { value } = ev.currentTarget
      setEditingValue(value)
      if (isEager) {
        onChange(value)
      }
    },
    [onChange, isEager],
  )

  return (
    <input
      {...props}
      value={editingValue !== undefined ? editingValue : value}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      onChange={handleChange}
    />
  )
}
