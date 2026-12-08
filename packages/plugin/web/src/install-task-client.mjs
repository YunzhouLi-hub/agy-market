const ACTIVE = new Set(['queued', 'preparing', 'installing']);
const READY = new Set(['awaiting-confirmation', 'installed', 'completed']);
const STOPPED = new Set(['cancelled', 'failed', 'interrupted']);

export function validateInstallTask(task) {
  if (!task || typeof task.taskId !== 'string' ||
      ![...ACTIVE, ...READY, ...STOPPED].includes(task.status)) {
    throw new Error('Invalid install task response');
  }
  return task;
}

// Closing a view detaches its poller; it never cancels the backend task.
export async function waitForInstallTask(initialTask, {
  readTask, onStatus = () => {}, isCurrent = () => true,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  let task = validateInstallTask(initialTask);
  while (isCurrent()) {
    onStatus(task);
    if (STOPPED.has(task.status)) {
      throw Object.assign(new Error(task.error?.message || task.error || `Install task ${task.status}`), { task });
    }
    if (READY.has(task.status)) return task;
    await delay(600);
    if (!isCurrent()) return null;
    task = validateInstallTask(await readTask(task.taskId));
  }
  return null;
}

export function installTaskProgress(task, language = 'zh-CN') {
  const en = language === 'en';
  const phases = en ? {
    queued: 'Queued', preparing: 'Preparing', resolving: 'Resolving version', downloading: 'Downloading',
    verifying: 'Verifying package', extracting: 'Extracting', scanning: 'Scanning', converting: 'Checking compatibility',
    validating: 'Validating entries', 'reading-tree': 'Reading package files', comparing: 'Comparing installed version', prepared: 'Saving scan report',
    'awaiting-confirmation': 'Waiting for confirmation', installing: 'Installing',
    installed: 'Installed on disk', completed: 'Check complete', cancelled: 'Cancelled', failed: 'Failed', interrupted: 'Interrupted'
  } : {
    queued: '排队中', preparing: '准备中', resolving: '解析版本', downloading: '下载中', verifying: '校验安装包',
    extracting: '解压中', scanning: '安全扫描', converting: '检查兼容性', validating: '核对入口',
    'reading-tree': '读取文件清单', comparing: '比对已安装版本', prepared: '保存扫描报告',
    'awaiting-confirmation': '等待确认', installing: '落盘安装中', installed: '已落盘', completed: '检查完成',
    cancelled: '已取消', failed: '失败', interrupted: '已中断'
  };
  const phase = ACTIVE.has(task.status) ? (task.progress?.phase || task.status) : task.status;
  let text = phases[phase] || phases[task.status] || phase;
  const received = task.progress?.receivedBytes;
  const total = task.progress?.totalBytes;
  let percent = null;
  if (phase === 'downloading' && Number.isFinite(received) && received >= 0) {
    const size = (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MiB` : `${(bytes / 1024).toFixed(1)} KiB`;
    text += ` · ${size(received)}`;
    if (Number.isFinite(total) && total > 0) {
      percent = Math.min(100, Math.floor(received / total * 100));
      text += ` / ${size(total)} (${percent}%)`;
    } else text += en ? ' · total size unknown' : ' · 总大小未知';
  }
  return { text, percent };
}
