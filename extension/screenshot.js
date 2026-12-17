// Chromium can briefly resize a visible widget for a CDP clip. Read the
// unmodified surface and keep the intermediate PNG inside the extension.
export async function captureScreenshot(params, metrics, send) {
  const original = () => send('Page.captureScreenshot', params)
  const { clip, format } = params
  if (!clip || params.captureBeyondViewport !== false || params.fromSurface === false ||
      !['png', 'jpeg', 'webp'].includes(format)) return original()

  const view = metrics.cssVisualViewport
  if (view.scale !== 1) return original()
  // Playwright uses the rounded content-size ratio to signal CSS output.
  // Use it only to identify the mode, never to calculate the output size.
  const device = clip.scale === 1
  if (!device && clip.scale !== 1 / (metrics.contentSize.width / metrics.cssContentSize.width))
    return original()

  // Both viewport widths exclude classic scrollbars, unlike the bitmap.
  const dpr = Math.round(metrics.visualViewport.clientWidth / view.clientWidth * 1e5) / 1e5
  if (!Number.isFinite(dpr) || dpr <= 0) return original()

  const frame = await send('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: false,
  })
  // Scrolling never invalidates a whole viewport frame. A document crop,
  // however, depends on the scroll origin at capture time.
  // Blink's integer innerWidth/Height may differ from the fractional
  // visual viewport by nearly one CSS pixel in either direction.
  const viewport = clip.x === view.pageX && clip.y === view.pageY &&
    clip.width > view.clientWidth - 1 && clip.height > view.clientHeight - 1
  if (!viewport) {
    const after = (await send('Page.getLayoutMetrics')).cssVisualViewport
    if (['pageX', 'pageY', 'clientWidth', 'clientHeight', 'scale', 'zoom'].some(key => after[key] !== view[key]))
      return original()
  }

  const result = await render(frame, params, view, dpr, device).catch(() => undefined)
  return result ?? original()
}

async function render(frame, { clip, format, quality }, view, dpr, device) {
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(frame.data) : Uint8Array.from(atob(frame.data), c => c.charCodeAt(0))
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
  try {
    // Playwright rounds an element's document bounds outwards to CSS pixels.
    // Allow the subpixel overhang at viewport edges, but never truncate a
    // genuinely offscreen request or return the entire frame for a small crop.
    const x = clip.x - view.pageX
    const y = clip.y - view.pageY
    const w = bitmap.width / dpr
    const h = bitmap.height / dpr
    if (x <= -1 || y <= -1 || x + clip.width >= w + 1 || y + clip.height >= h + 1) return
    const full = x === 0 && y === 0 && Math.abs(clip.width - w) < 1 && Math.abs(clip.height - h) < 1
    const width = device ? (full ? bitmap.width : Math.round(clip.width * dpr)) : clip.width
    const height = device ? (full ? bitmap.height : Math.round(clip.height * dpr)) : clip.height
    if (full && format === 'png' && width === bitmap.width && height === bitmap.height) return frame

    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    context.imageSmoothingQuality = 'high'
    if (full) context.drawImage(bitmap, 0, 0, width, height)
    else context.drawImage(bitmap, x * dpr, y * dpr, clip.width * dpr, clip.height * dpr, 0, 0, width, height)
    const type = 'image/' + format
    const blob = await canvas.convertToBlob({ type, quality: quality === undefined ? undefined : quality / 100 })
    if (blob.type !== type) return
    const output = new Uint8Array(await blob.arrayBuffer())
    if (output.toBase64) return { data: output.toBase64() }
    let binary = ''
    for (let i = 0; i < output.length; i += 16384)
      binary += String.fromCharCode(...output.subarray(i, i + 16384))
    return { data: btoa(binary) }
  } finally {
    bitmap.close()
  }
}
