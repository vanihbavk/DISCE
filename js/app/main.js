// Application entrypoint: loads bridge globals first, then wires all app modules and boots.

import '../bridge/index.js';

import { initModalStackObserver } from './state.js';
import { ensureKatexLoadHook } from './markdown.js';
import { initCloudSync } from './cloud-sync.js';
import { initEditor } from './editor.js';
import { initRouter } from './router.js';
import { initWorkspace } from './workspace.js';
import { initScratchpad } from './scratchpad.js';
import { initAudio } from './audio.js';
import { initSheets } from './sheets.js';
import { initProfile, bootApp } from './profile.js';

ensureKatexLoadHook();
initModalStackObserver();
initCloudSync();
initEditor();
initRouter();
initWorkspace();
initScratchpad();
initAudio();
initSheets();
initProfile();
bootApp();
