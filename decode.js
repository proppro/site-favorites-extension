async function decodeIcon(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const src = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
  } finally {
    URL.revokeObjectURL(src);
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message?.type !== 'DECODE_ICON') return;
  decodeIcon(message.dataUrl).then(() => reply(true), () => reply(false));
  return true;
});
