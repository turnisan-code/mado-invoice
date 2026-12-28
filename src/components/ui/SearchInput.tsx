// The search field of a list. The list follows every letter, so all that is left for the phone's
// keyboard to do is to say „Suchen“ and get out of the way of what was found.
export function SearchInput(props: Omit<React.ComponentProps<'input'>, 'type' | 'enterKeyHint' | 'onKeyDown'>) {
  return <input {...props} type="search" enterKeyHint="search" onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
}
