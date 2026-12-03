const { app, BrowserWindow, screen } = require('electron')

app.setPath('userData', process.env.WHYCODE_SCREENSHOT_TEST_DIR)
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, opacity: 0, skipTaskbar: true, width: 480, height: 320 })
  window.setIgnoreMouseEvents(true)
  await window.loadURL('data:text/html,<title>WhyCode Screenshot Test Window</title><body style="background:tomato">Screenshot fixture</body>')
  process.send({ handle: window.getNativeWindowHandle().readBigUInt64LE().toString(), title: window.getTitle() })
  let duplicate, tile
  process.on('message', async state => {
    if (state === 'screen-region') {
      const { x, y, width, height } = screen.getPrimaryDisplay().bounds
      tile = new BrowserWindow({
        x: x + Math.floor(width / 2) - 80, y: y + Math.floor(height / 2) - 80, width: 160, height: 160,
        show: false, frame: false, focusable: false, alwaysOnTop: true, skipTaskbar: true, backgroundColor: '#ff6347',
      })
      await tile.loadURL('data:text/html,<body style="background:tomato">Screenshot fixture</body>')
      tile.showInactive()
    }
    if (state === 'remove-region') { tile.destroy(); tile = undefined }
    if (state === 'duplicate') {
      duplicate = new BrowserWindow({ show: false, opacity: 0, skipTaskbar: true, width: 600, height: 400 })
      await duplicate.loadURL('data:text/html,<title>WhyCode Screenshot Test Window</title>')
    }
    if (state === 'remove-duplicate') { duplicate.destroy(); duplicate = undefined }
    if (state === 'launcher-title') window.setTitle('WhyCode Launcher Child')
    if (state === 'original-title') window.setTitle('WhyCode Screenshot Test Window')
    if (state === 'large') window.setSize(1400, 880)
    if (state === 'background') window.showInactive()
    if (state === 'minimized') window.minimize()
    if (state === 'hidden') window.hide()
    setTimeout(() => process.send({ state, tile: tile?.getNativeWindowHandle().readBigUInt64LE().toString() }), 350)
  })
})
process.on('disconnect', () => app.quit())
