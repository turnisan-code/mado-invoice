import { createElement, type PropsWithChildren, type ReactNode } from 'react'
import { Text as RendererText, type TextProps } from '@react-pdf/renderer'
import { printable } from '@/lib/pdf/printable'

function clean(node: ReactNode): ReactNode {
  if (typeof node === 'string') return printable(node)
  return Array.isArray(node) ? node.map(clean) : node
}

// The Text of every PDF, in place of the renderer's: whatever is printed, a text of the app or one that was typed,
// passes here, in the browser's preview as on the server. No JSX, so that the tests can render it.
export function Text({ children, ...props }: PropsWithChildren<TextProps>) {
  const { render } = props
  // The renderer takes a text for a changing one (a page number) as soon as it has the prop at all.
  if (render) props.render = page => clean(render(page))
  return createElement(RendererText, props, clean(children))
}
