// Bridge between the sandboxed UI and the main process.
const { contextBridge, ipcRenderer, webUtils, webFrame } = require('electron');

async function readAudio(url) {
  const response = await fetch(await url);
  if (!response.ok) throw new Error(`Could not read audio (HTTP ${response.status}).`);
  return response.arrayBuffer();
}

contextBridge.exposeInMainWorld('cdj', {
  library: {
    list: () => ipcRenderer.invoke('library:list'),
    update: (id, patch) => ipcRenderer.invoke('library:update', id, patch),
    remove: (id, opts) => ipcRenderer.invoke('library:remove', id, opts),
    audioUrl: (id) => ipcRenderer.invoke('library:readAudio', id),
    readAudio: (id) => readAudio(ipcRenderer.invoke('library:readAudio', id)),
    importDialog: () => ipcRenderer.invoke('library:importDialog'),
    importFiles: (files) =>
      ipcRenderer.invoke(
        'library:importPaths',
        Array.from(files).map((f) => webUtils.getPathForFile(f)).filter(Boolean),
      ),
    openFolder: () => ipcRenderer.invoke('library:openFolder'),
    get: (id) => ipcRenderer.invoke('library:get', id),
    importFolder: () => ipcRenderer.invoke('library:importFolder'),
    relocate: () => ipcRenderer.invoke('library:relocate'),
    reveal: (id) => ipcRenderer.invoke('library:reveal', id),
    writeTags: (id) => ipcRenderer.invoke('tags:write', id),
    importCollection: (kind) => ipcRenderer.invoke('interop:import', kind),
    exportRekordbox: (opts) => ipcRenderer.invoke('interop:exportRekordbox', opts),
    exportM3u: (opts) => ipcRenderer.invoke('interop:exportM3u', opts),
    folders: () => ipcRenderer.invoke('folders:list'),
    addFolder: () => ipcRenderer.invoke('folders:add'),
    removeFolder: (dir) => ipcRenderer.invoke('folders:remove', dir),
    onProgress: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('library:importProgress', handler);
      return () => ipcRenderer.removeListener('library:importProgress', handler);
    },
    onChanged: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('library:changed', handler);
      return () => ipcRenderer.removeListener('library:changed', handler);
    },
  },
  playlists: {
    list: () => ipcRenderer.invoke('playlists:list'),
    create: (opts) => ipcRenderer.invoke('playlists:create', opts),
    rename: (id, name) => ipcRenderer.invoke('playlists:rename', id, name),
    setRules: (id, rules) => ipcRenderer.invoke('playlists:setRules', id, rules),
    remove: (id) => ipcRenderer.invoke('playlists:delete', id),
    tracks: (id) => ipcRenderer.invoke('playlists:tracks', id),
    add: (id, trackIds) => ipcRenderer.invoke('playlists:add', id, trackIds),
    removeTracks: (id, trackIds) => ipcRenderer.invoke('playlists:remove', id, trackIds),
    move: (id, trackId, beforeId) => ipcRenderer.invoke('playlists:move', id, trackId, beforeId),
  },
  history: {
    addPlay: (play) => ipcRenderer.invoke('history:addPlay', play),
    addTransition: (info) => ipcRenderer.invoke('history:addTransition', info),
    sessions: () => ipcRenderer.invoke('history:sessions'),
    plays: (id) => ipcRenderer.invoke('history:plays', id),
    transitions: (id) => ipcRenderer.invoke('history:transitions', id),
    rename: (id, name) => ipcRenderer.invoke('history:rename', id, name),
    remove: (id) => ipcRenderer.invoke('history:delete', id),
    current: () => ipcRenderer.invoke('history:current'),
  },
  cc: {
    search: (query) => ipcRenderer.invoke('cc:search', query),
    download: (url, jobId) => ipcRenderer.invoke('cc:download', url, jobId),
    cancel: (jobId) => ipcRenderer.invoke('cc:cancel', jobId),
    onProgress: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('download:progress', handler);
      return () => ipcRenderer.removeListener('download:progress', handler);
    },
  },
  spotify: {
    hasKeys: () => ipcRenderer.invoke('spotify:hasKeys'),
    setKeys: (id, secret) => ipcRenderer.invoke('spotify:setKeys', id, secret),
    search: (query) => ipcRenderer.invoke('spotify:search', query),
    download: (result, jobId) => ipcRenderer.invoke('spotify:download', result, jobId),
  },
  ytdlp: {
    status: () => ipcRenderer.invoke('ytdlp:status'),
    update: () => ipcRenderer.invoke('ytdlp:update'),
  },
  stems: {
    status: (id) => ipcRenderer.invoke('stems:status', id),
    setup: () => ipcRenderer.invoke('stems:setup'),
    downloadModel: () => ipcRenderer.invoke('stems:downloadModel'),
    onModelProgress: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('stems:modelProgress', handler);
      return () => ipcRenderer.removeListener('stems:modelProgress', handler);
    },
    separate: (id, left, right) => ipcRenderer.invoke('stems:separate', id, left, right),
    audioUrl: (id, name) => ipcRenderer.invoke('stems:read', id, name),
    read: (id, name) => readAudio(ipcRenderer.invoke('stems:read', id, name)),
    onProgress: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('stems:progress', handler);
      return () => ipcRenderer.removeListener('stems:progress', handler);
    },
  },
  video: {
    status: (id) => ipcRenderer.invoke('video:status', id),
    get: (id) => ipcRenderer.invoke('video:get', id),
    onProgress: (fn) => {
      const handler = (_e, payload) => fn(payload);
      ipcRenderer.on('video:progress', handler);
      return () => ipcRenderer.removeListener('video:progress', handler);
    },
  },
  live: {
    setPerf: (on) => ipcRenderer.invoke('live:setPerf', on),
    setPlaying: (on) => ipcRenderer.send('live:playing', on),
    snapshot: (json) => ipcRenderer.send('session:snapshot', json),
    recover: () => ipcRenderer.invoke('session:recover'),
  },
  rec: {
    folder: () => ipcRenderer.invoke('rec:folder'),
    chooseFolder: () => ipcRenderer.invoke('rec:chooseFolder'),
    start: (opts) => ipcRenderer.invoke('rec:start', opts),
    chunk: (l, r) => ipcRenderer.send('rec:chunk', l, r),
    stop: (opts) => ipcRenderer.invoke('rec:stop', opts),
    show: (file) => ipcRenderer.invoke('rec:show', file),
    onError: (fn) => {
      const handler = (_e, msg) => fn(msg);
      ipcRenderer.on('rec:error', handler);
      return () => ipcRenderer.removeListener('rec:error', handler);
    },
  },
  osc: { send: (packet) => ipcRenderer.send('osc:send', packet) },
  toggleFullscreen: () => ipcRenderer.invoke('window:toggleFullscreen'),
  zoom: { get: () => webFrame.getZoomFactor(), set: (f) => webFrame.setZoomFactor(f) },
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
});
