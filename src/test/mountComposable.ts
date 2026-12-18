/**
 * Run a composable inside a real Vue component instance without a DOM (vitest runs in Node): a no-op custom renderer
 * gives it a setup context, so lifecycle hooks such as onUnmounted fire when the test unmounts.
 */
import { createRenderer, defineComponent } from 'vue'

type Host = Record<string, never>

const { createApp } = createRenderer<Host, Host>({
  patchProp() {},
  insert() {},
  remove() {},
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  setText() {},
  setElementText() {},
  parentNode: () => null,
  nextSibling: () => null,
})

export function mountComposable<T>(fn: () => T): { result: T; unmount: () => void } {
  let result: T | undefined
  const app = createApp(defineComponent({
    setup() {
      result = fn()
      return () => null
    },
  }))
  app.mount({})
  let mounted = true
  return { result: result as T, unmount: () => { if (mounted) app.unmount(); mounted = false } }
}
