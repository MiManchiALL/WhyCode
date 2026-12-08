// 鼠标选中菜单项后，Radix 将焦点还给入口时，Chromium 仍可能匹配 :focus-visible。
// 在文档捕获阶段记录输入方式，覆盖 Portal 内的操作，不干预焦点转移。
const root = document.documentElement
const onPointerDown = () => root.toggleAttribute('data-pointer-input', true)
function onKeyDown(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.key === 'Shift') return
  root.removeAttribute('data-pointer-input')
}

document.addEventListener('pointerdown', onPointerDown, true)
document.addEventListener('keydown', onKeyDown, true)

if (import.meta.hot) import.meta.hot.dispose(() => {
  document.removeEventListener('pointerdown', onPointerDown, true)
  document.removeEventListener('keydown', onKeyDown, true)
  root.removeAttribute('data-pointer-input')
})
