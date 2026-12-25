'use strict';

// Strip terminal escape sequences and control characters from untrusted
// text (model output, file contents, tool results) before it reaches the
// terminal. Keeps \n and \t; everything else in C0/C1/DEL is removed,
// including CSI, OSC (hyperlinks, clipboard), DCS/APC/PM/SOS strings and
// lone ESC sequences.
function sanitizeTerminalText(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC ... BEL/ST
    .replace(/\x1b[PX^_][^\x1b]*(?:\x1b\\)/g, '') // DCS/SOS/PM/APC ... ST
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[ -/]*[@-~]/g, '') // other ESC sequences
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''); // C0 (except \t \n), DEL, C1
}

module.exports = { sanitizeTerminalText };
