// Names from Wi-Fi, Bluetooth, Spotify, installed apps, the filesystem and so
// on are chosen by someone else. Anything like that goes through this before it
// is put into an innerHTML string.
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
