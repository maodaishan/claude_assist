'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const inv = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);

contextBridge.exposeInMainWorld('cc', {
  term: {
    open: inv('term:open'),
    close: inv('term:close'),
    reconnect: inv('term:reconnect'),
    input: (id, d) => ipcRenderer.send('term:input', id, d),
    resize: (id, c, r) => ipcRenderer.send('term:resize', id, c, r),
    onData: (fn) => ipcRenderer.on('term:data', (_e, id, d) => fn(id, d)),
    onStatus: (fn) => ipcRenderer.on('term:status', (_e, id, s, m) => fn(id, s, m)),
  },
  sessions: { list: inv('sessions:list'), kill: inv('sessions:kill') },
  worktree: { create: inv('worktree:create') },
  rfs: { list: inv('rfs:list'), mkdir: inv('rfs:mkdir'), del: inv('rfs:delete') },
  lfs: { list: inv('lfs:list'), places: inv('lfs:places'), mkdir: inv('lfs:mkdir'), open: inv('lfs:open'), reveal: inv('lfs:reveal') },
  xfer: {
    download: inv('xfer:download'),
    upload: inv('xfer:upload'),
    onProgress: (fn) => ipcRenderer.on('xfer:progress', (_e, p) => fn(p)),
  },
  inbox: { pasteImage: inv('inbox:pasteImage'), upload: inv('inbox:upload') },
  clipboardHasImage: inv('clipboard:hasImage'),
  clipboardText: inv('clipboard:readText'),
  pickFiles: inv('dialog:pickFiles'),
  focusWindow: () => ipcRenderer.send('win:focus'),
  usage: inv('usage:get'),
  config: {
    get: inv('config:get'),
    save: inv('config:save'),
    setTabs: inv('config:setTabs'),
    sshHosts: inv('config:sshHosts'),
    resetHostKey: inv('config:resetHostKey'),
    pickKey: inv('config:pickKey'),
    test: inv('conn:test'),
  },
  pathForFile: (f) => webUtils.getPathForFile(f),
  platform: process.platform,
});
