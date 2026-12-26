(async () => {
  applyLayout();
  await loadWorkspaces();
  await loadInfo(false);
  await loadAgentsAndSessions(false);
  await refreshSchedulerOverview(false);
  // Keep top-bar scheduler pill updated smoothly in the background
  setInterval(() => refreshSchedulerOverview(false), 4500);
})().catch((e) => {
  setStatus("工作台载入失败", "err");
  showToast(e.message, "err", 10000);
});
