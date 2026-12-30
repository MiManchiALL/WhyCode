export interface BrowserNodeGeometry {
  bounds: { x: number; y: number; width: number; height: number }
  point: { x: number; y: number }
  tag: string
  inputType?: string
}

/** 在网页自身的坐标系内检查布局、滚动裁切与遮挡，文本使用自己的 Range。 */
export const browserNodeGeometry = `function(requireEnabled = false, scope) {
  if (!this.isConnected) return null;
  const text = this.nodeType === 3;
  const element = text ? this.parentElement : this;
  if (!element || element.nodeType !== 1) return null;
  const document = element.ownerDocument, view = document.defaultView;
  const parent = node => node.parentElement || node.getRootNode().host;
  const contains = (root, node) => {
    for (let current = node; current; current = parent(current)) if (current === root) return true;
    return false;
  };
  if (scope && !contains(scope, element)) return null;
  const hitAt = (x,y) => {
    let hit = document.elementFromPoint(x,y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x,y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return text ? hit === element : contains(element, hit);
  };
  let left = 0, top = 0, right = view.innerWidth, bottom = view.innerHeight;
  if (view.getComputedStyle(element).visibility !== 'visible') return null;
  for (let current = element; current; current = parent(current)) {
    if (requireEnabled && current.matches(':disabled,[aria-disabled="true"]')) throw Error('元素不可用，请重新观察');
    const style = view.getComputedStyle(current);
    if (style.display === 'none' || Number(style.opacity) === 0) return null;
    if (current === element) continue;
    const rect = current.getBoundingClientRect();
    if (/(hidden|clip|scroll|auto)/.test(style.overflowX)) {
      left = Math.max(left, rect.left + current.clientLeft);
      right = Math.min(right, rect.left + current.clientLeft + current.clientWidth);
    }
    if (/(hidden|clip|scroll|auto)/.test(style.overflowY)) {
      top = Math.max(top, rect.top + current.clientTop);
      bottom = Math.min(bottom, rect.top + current.clientTop + current.clientHeight);
    }
  }
  let rects;
  if (text) {
    const range = document.createRange();
    range.selectNodeContents(this);
    rects = range.getClientRects();
  } else rects = element.getClientRects();
  for (const rect of rects) {
    const x = Math.max(left, rect.left), y = Math.max(top, rect.top);
    const width = Math.min(right, rect.right) - x, height = Math.min(bottom, rect.bottom) - y;
    if (width < 1 || height < 1) continue;
    const positions = [[0.5,0.5],[0.1,0.1],[0.9,0.1],[0.1,0.9],[0.9,0.9]];
    for (const [dx,dy] of positions) {
      const point = {x:x + width * dx, y:y + height * dy};
      if (hitAt(point.x,point.y)) return {bounds:{x,y,width,height}, point,
        tag:element.localName, ...(element.localName === 'input' ? {inputType:element.type} : {})};
    }
  }
  return null;
}`

/** 文档 load 可能早于 SPA 内容；观察等待实际内容，不把背景色或空布局当成就绪。 */
export const browserHasVisibleContent = `(() => {
  if (!document.body || document.readyState === 'loading') return false;
  const geometry = ${browserNodeGeometry};
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === 1) {
        if (['SCRIPT','STYLE','TEMPLATE','NOSCRIPT'].includes(node.tagName)) return NodeFilter.FILTER_REJECT;
        if (!node.checkVisibility({opacityProperty:true, visibilityProperty:true, contentVisibilityAuto:true})
          && getComputedStyle(node).display !== 'contents') return NodeFilter.FILTER_REJECT;
        return ['IMG','SVG','CANVAS','VIDEO','IFRAME','INPUT','TEXTAREA'].includes(node.tagName.toUpperCase())
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
      return node.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    }
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (geometry.call(node)) return true;
  }
  return false;
})()`
