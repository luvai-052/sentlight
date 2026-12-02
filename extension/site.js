// Tells the Sentlight website which extension version is installed, and nothing else.
document.documentElement.dataset.sentlightExtension = chrome.runtime.getManifest().version;
