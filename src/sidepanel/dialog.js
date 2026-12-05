// 非阻塞原生 <dialog> 确认/输入弹窗，替代 window.confirm / window.prompt

let dlgEl = null;

function ensureDialog() {
  if (dlgEl && dlgEl.isConnected) return dlgEl;
  dlgEl = document.createElement('dialog');
  dlgEl.className = 'rv-dialog';
  dlgEl.id = 'rv-confirm-dialog';
  dlgEl.innerHTML = `
    <form method="dialog" class="rv-dlg-form">
      <h3 class="rv-dlg-title" id="rv-dlg-title"></h3>
      <p class="rv-dlg-msg" id="rv-dlg-msg"></p>
      <div class="rv-dlg-input-wrap hidden" id="rv-dlg-input-wrap">
        <input type="text" class="rv-dlg-input" id="rv-dlg-input" autocomplete="off" />
      </div>
      <div class="rv-dlg-actions">
        <button type="button" class="btn" id="rv-dlg-cancel">取消</button>
        <button type="submit" class="btn primary" id="rv-dlg-ok">确定</button>
      </div>
    </form>
  `;
  document.body.appendChild(dlgEl);
  return dlgEl;
}

export function confirmDialog({
  title = '请确认',
  message = '',
  confirmText = '确定',
  cancelText = '取消',
  danger = false,
  requireText = '',
  placeholder = '',
} = {}) {
  return new Promise((resolve) => {
    const dlg = ensureDialog();
    const titleEl = dlg.querySelector('#rv-dlg-title');
    const msgEl = dlg.querySelector('#rv-dlg-msg');
    const inpWrap = dlg.querySelector('#rv-dlg-input-wrap');
    const inpEl = dlg.querySelector('#rv-dlg-input');
    const cancelBtn = dlg.querySelector('#rv-dlg-cancel');
    const okBtn = dlg.querySelector('#rv-dlg-ok');

    titleEl.textContent = String(title || '请确认');
    msgEl.textContent = String(message || '');
    cancelBtn.textContent = String(cancelText || '取消');
    okBtn.textContent = String(confirmText || '确定');
    okBtn.className = danger ? 'btn danger' : 'btn primary';

    const needInput = Boolean(requireText);
    inpWrap.classList.toggle('hidden', !needInput);
    inpEl.value = '';
    inpEl.placeholder = placeholder || (needInput ? `请输入「${requireText}」以确认` : '');
    okBtn.disabled = needInput;

    const cleanup = () => {
      cancelBtn.removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('click', onBackdrop);
      form.removeEventListener('submit', onSubmit);
      inpEl.removeEventListener('input', onInput);
    };

    const finish = (val) => {
      cleanup();
      try { if (dlg.open) dlg.close(); } catch (_) {}
      resolve(val);
    };

    const onCancel = (e) => {
      if (e) e.preventDefault();
      finish(false);
    };

    const onBackdrop = (e) => {
      if (e.target === dlg) finish(false);
    };

    const onInput = () => {
      if (needInput) {
        okBtn.disabled = inpEl.value.trim() !== requireText;
      }
    };

    const onSubmit = (e) => {
      e.preventDefault();
      if (needInput && inpEl.value.trim() !== requireText) return;
      finish(true);
    };

    const form = dlg.querySelector('form');
    cancelBtn.addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('click', onBackdrop);
    inpEl.addEventListener('input', onInput);
    form.addEventListener('submit', onSubmit);

    if (typeof dlg.showModal === 'function') {
      dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
    if (needInput) inpEl.focus();
    else okBtn.focus();
  });
}
