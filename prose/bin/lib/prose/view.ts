/// <reference lib="dom" />

// The rendered doc as the page's scripts reach it: the element that holds it
// and the window it lives in. A markdown doc renders into the page's own
// #content. An HTML doc renders in an iframe, whose document is a separate
// realm with its own selection and highlight registry.
export type View = { root: HTMLElement; win: Window & typeof globalThis }

// Sets or clears a named CSS highlight in the view's own registry, built with
// that realm's Highlight
export function setHighlight(view: View | null, name: string, range: Range | null) {
  if (!view) return
  if (range) view.win.CSS.highlights.set(name, new view.win.Highlight(range))
  else view.win.CSS.highlights.delete(name)
}
