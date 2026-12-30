import os from 'node:os';
import { execFile } from 'node:child_process';

// Desktop alerts can appear on a lock screen. Only these constant strings ever
// leave the reader, even when several agents are running in different projects.
export function notificationCommand(kind, provider, platform = process.platform,
  wsl = !!process.env.WSL_DISTRO_NAME || /microsoft/i.test(os.release())) {
  const agent = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude Code' : 'An agent';
  let message;
  if (kind === 'test') message = 'Companion notifications are working.';
  else if (kind === 'attention') message = `${agent} needs your input.`;
  else if (kind === 'done') message = `${agent} finished a turn.`;
  else throw new Error('Unknown notification type');
  if (platform === 'darwin') {
    return ['osascript', '-e', `display notification "${message}" with title "Komado"`];
  }
  if (platform === 'win32' || (platform === 'linux' && wsl)) {
    // Use the built-in PowerShell app ID so no registration or policy change
    // is required. Avoid nested double quotes across the WSL/Windows boundary.
    const script = String.raw`
      try {
        Set-Variable -Name ErrorActionPreference -Value Stop
        Set-Variable -Name doc -Value ([Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime]::new())
        (Get-Variable doc -ValueOnly).LoadXml('<toast><visual><binding template=''ToastGeneric''><text>Komado</text><text>${message}</text></binding></visual></toast>')
        Set-Variable -Name toast -Value ([Windows.UI.Notifications.ToastNotification,Windows.UI.Notifications,ContentType=WindowsRuntime]::new((Get-Variable doc -ValueOnly)))
        [Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe').Show((Get-Variable toast -ValueOnly))
      } catch { exit 1 }
    `;
    return ['powershell.exe', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script];
  }
  return ['notify-send', '--app-name=Komado', 'Komado', message];
}

export async function sendNotification(kind, provider, signal) {
  const [bin, ...args] = notificationCommand(kind, provider);
  await new Promise((resolve, reject) => {
    execFile(bin, args, { signal, windowsHide: true, timeout: 5000, maxBuffer: 16384 }, (error) => {
      if (!error) return resolve();
      // Do not echo the command, host environment or process output into Ink.
      reject(new Error(error.code === 'ENOENT'
        ? `${bin} unavailable. Install or enable it for desktop notifications.`
        : `${bin} could not send a notification. Check desktop notification permissions.`));
    });
  });
  return `Notification requested via ${bin}. If it did not appear, check notification permissions and Do Not Disturb.`;
}
