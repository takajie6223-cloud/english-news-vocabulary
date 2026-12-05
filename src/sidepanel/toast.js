// 非阻塞轻量 Toast 通知（替代原生 alert 阻塞交互）
let stackEl = null;

function ensureStack() {
  if (stackEl && stackEl.isConnected) return stackEl;
  stackEl = document.getElementById('rv-toast-stack');
  if (!stackEl) {
    stackEl = document.createElement('div');
    stackEl.id = 'rv-toast-stack';
    stackEl.className = 'rv-toast-stack';
    stackEl.setAttribute('aria-live', 'polite');
    document.body.appendChild(stackEl);
  }
  return stackEl;
}

export function showToast(message, opts = {}) {
  const text = String(message || '').trim();
  if (!text) return;
  const type = opts.type === 'ok' || opts.type === 'err' || opts.type === 'warn' ? opts.type : 'info';
  const duration = Number(opts.duration) > 0 ? Number(opts.duration) : (type === 'err' ? 4200 : 2800);
  const stack = ensureStack();

  const item = document.createElement('div');
  item.className = `rv-toast rv-toast-${type}`;
  item.textContent = text;
  stack.appendChild(item);

  // 限制同屏最多 3 条
  while (stack.children.length > 3) {
    stack.firstElementChild.remove();
  }

  requestAnimationFrame(() => item.classList.add('show'));
  setTimeout(() => {
    item.classList.remove('show');
    setTimeout(() => {
      try { item.remove(); } catch (_) {}
    }, 220);
  }, duration);
}
