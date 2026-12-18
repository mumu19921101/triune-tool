// 遠端裝置配對：輸入主機電腦 Triune Tool 產生的 6 位數配對碼。
document.getElementById('pairForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('msg');
  const btn = e.target.querySelector('button');
  btn.disabled = true; msg.textContent = '配對中…';
  try {
    const r = await fetch('/api/remote/pair', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'tri' },
      body: JSON.stringify({ name: document.getElementById('name').value, code: document.getElementById('code').value }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || '配對失敗');
    msg.textContent = `配對完成：${j.device.name}。正在打開 Triune Tool…`;
    location.href = '/';
  } catch (err) { msg.textContent = err.message; btn.disabled = false; }
});
