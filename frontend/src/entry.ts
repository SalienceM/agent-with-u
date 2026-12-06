// 浏览器子窗口仅接收原窗口的网页画面和操作回执，不初始化第二个工作台连接池。
if (new URLSearchParams(location.search).has('sessionBrowserWindow')) {
  void import('./components/SessionBrowserWindow');
} else {
  void import('./main');
}
