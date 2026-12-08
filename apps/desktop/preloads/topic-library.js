'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('topicLibrary', {
    owners: () => ipcRenderer.invoke('topic-library:owners'),
    onThemeUpdated: callback => {
        ipcRenderer.on('theme-updated', (_event, mode) => callback(mode));
    },
    onThemeStylesheetUpdated: callback => {
        ipcRenderer.on('theme-stylesheet-updated', (_event, revision) => callback(revision));
    },
    query: request => ipcRenderer.invoke('topic-library:query', request),
    select: request => ipcRenderer.invoke('topic-library:select', request),
    preview: scope => ipcRenderer.invoke('topic-library:preview', scope),
    categories: scope => ipcRenderer.invoke('topic-library:categories', scope),
    categoryDistribution: scope => ipcRenderer.invoke('topic-library:category-distribution', scope),
    onOwnerChanged: callback => {
        ipcRenderer.on('topic-library:owner-changed', (_event, value) => callback(value));
    },
    onSortChanged: callback => {
        ipcRenderer.on('topic-library:sort-changed', (_event, value) => callback(value));
    },
});
