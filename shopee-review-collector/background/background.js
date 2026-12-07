// Shopee Review Collector - Background Script

importScripts('../sites.js', 'downloads.js', '../batch/shared.js', '../batch/store.js', '../batch/xlsx.js', '../batch/worker.js');

// 监听安装事件
chrome.runtime.onInstalled.addListener(function(details) {
  if (details.reason === 'install') {
    console.log('[Shopee Collector] Extension installed');
  } else if (details.reason === 'update') {
    console.log('[Shopee Collector] Extension updated');
  }
});

// 监听来自content script和popup的消息
chrome.runtime.onMessage.addListener(function(request, sender, sendResponse) {
  if (request.action === 'progress') {
    // 转发进度消息到popup
    chrome.runtime.sendMessage(request).catch(() => {
      // popup可能未打开，忽略错误
    });
  }
  
  return false;
});

console.log('[Shopee Collector] Background script loaded');
