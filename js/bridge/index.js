import {
  axiomClearLocalState,
  axiomLoadState,
  axiomSaveState,
  runLegacyMigration,
} from './storage.js';
import {
  axiomCloudLogin,
  axiomCloudPull,
  axiomCloudPullWithMeta,
  axiomCloudPush,
  axiomCloudRecover,
  axiomCloudRegister,
  axiomCloudResetCache,
  axiomCloudSignOut,
  axiomCloudStatus,
  axiomGuestPing,
} from './cloud.js';
import {
  axiomDownloadLangPack,
  axiomGetLangPacks,
  axiomIsPackDownloading,
  axiomIsPackInstalled,
  axiomRemoveLangPack,
  setPackLifecycleHooks,
} from './packs.js';
import {
  abortLane,
  axiomIsLangReady,
  axiomLoadLangBundle,
  axiomLoadLevel,
  axiomWarmupCompiler,
  axiomWarmupInstalledRuntimes,
  clearWarmupStateFor,
  laneFor,
  resetSessionWarmup,
} from './lanes.js';
import {
  axiomAbortEval,
  axiomAbortFreestyle,
  axiomCompileFreestyle,
  axiomEvaluate,
  axiomExecFreestyle,
  axiomExecFreestyleLive,
  axiomLiveSupported,
  axiomRunCustom,
} from './runner.js';

runLegacyMigration();

setPackLifecycleHooks({
  onPackInstalled: () => {
    resetSessionWarmup();
  },
  onPackRemoved: (langId) => {
    const lane = laneFor(langId);
    abortLane(lane);
    clearWarmupStateFor(langId);
    resetSessionWarmup();
  },
});

export async function axiomSetFullscreen(on) {
  try {
    if (on) {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } else if (document.fullscreenElement && document.exitFullscreen) {
      await document.exitFullscreen();
    }
  } catch (_) {}
}

const bridgeApi = {
  axiomIsLangReady,
  axiomIsPackInstalled,
  axiomWarmupCompiler,
  axiomWarmupInstalledRuntimes,
  axiomAbortEval,
  axiomAbortFreestyle,
  axiomLoadState,
  axiomSaveState,
  axiomClearLocalState,
  axiomCloudStatus,
  axiomCloudRegister,
  axiomCloudLogin,
  axiomCloudRecover,
  axiomCloudSignOut,
  axiomCloudPullWithMeta,
  axiomCloudPull,
  axiomCloudResetCache,
  axiomCloudPush,
  axiomGuestPing,
  axiomLoadLevel,
  axiomLoadLangBundle,
  axiomGetLangPacks,
  axiomIsPackDownloading,
  axiomDownloadLangPack,
  axiomRemoveLangPack,
  axiomSetFullscreen,
  axiomEvaluate,
  axiomRunCustom,
  axiomCompileFreestyle,
  axiomLiveSupported,
  axiomExecFreestyleLive,
  axiomExecFreestyle,
};

if (typeof window !== 'undefined') {
  Object.assign(window, bridgeApi);
}

export {
  axiomIsLangReady,
  axiomIsPackInstalled,
  axiomWarmupCompiler,
  axiomWarmupInstalledRuntimes,
  axiomAbortEval,
  axiomAbortFreestyle,
  axiomLoadState,
  axiomSaveState,
  axiomClearLocalState,
  axiomCloudStatus,
  axiomCloudRegister,
  axiomCloudLogin,
  axiomCloudRecover,
  axiomCloudSignOut,
  axiomCloudPullWithMeta,
  axiomCloudPull,
  axiomCloudResetCache,
  axiomCloudPush,
  axiomGuestPing,
  axiomLoadLevel,
  axiomLoadLangBundle,
  axiomGetLangPacks,
  axiomIsPackDownloading,
  axiomDownloadLangPack,
  axiomRemoveLangPack,
  axiomEvaluate,
  axiomRunCustom,
  axiomCompileFreestyle,
  axiomLiveSupported,
  axiomExecFreestyleLive,
  axiomExecFreestyle,
};
