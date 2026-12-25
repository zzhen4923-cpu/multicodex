import { spawnSync } from "node:child_process";
import os from "node:os";

export interface FirewallHint {
  checked: boolean;
  portAllowed: boolean;
  publicProfileDetected: boolean;
}

export interface NetworkInfo {
  primaryLanIp: string | null;
  lanIps: Array<{ name: string; ip: string; score: number }>;
  tailscaleIps: Array<{ name: string; ip: string }>;
  firewall?: FirewallHint;
}

export function checkWindowsFirewall(port: number): FirewallHint {
  if (process.platform !== "win32") {
    return { checked: false, portAllowed: true, publicProfileDetected: false };
  }
  try {
    const cmd = `
      $pub = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' -and $_.InterfaceAlias -notmatch 'Mihomo|Clash|WSL|vEthernet' }).Count -gt 0;
      $hasRule = @(Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -eq '${port}' } | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' }).Count -gt 0;
      if (-not $hasRule) {
        $hasRule = @(Get-NetFirewallRule -Enabled True -Direction Inbound -Action Allow -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'MultiCodex' }).Count -gt 0;
      }
      Write-Output "$hasRule|$pub"
    `;
    const res = spawnSync("powershell.exe", ["-NoProfile", "-Command", cmd], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    const out = (res.stdout || "").trim();
    const [allowedStr, pubStr] = out.split("|");
    return {
      checked: Boolean(out),
      portAllowed: allowedStr === "True",
      publicProfileDetected: pubStr === "True",
    };
  } catch {
    return { checked: false, portAllowed: false, publicProfileDetected: false };
  }
}

function isTailscaleIp(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return false;
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isFakeOrLinkLocal(ip: string): boolean {
  return (
    ip.startsWith("127.") ||
    ip.startsWith("169.254.") ||
    ip.startsWith("198.18.") ||
    ip.startsWith("198.19.")
  );
}

function scoreInterface(name: string, ip: string): number {
  const lower = name.toLowerCase();
  let score = 50;

  if (/wi-?fi|wlan|wireless|以太网|ethernet|en0|eth0/.test(lower)) score += 40;
  if (ip.startsWith("192.168.")) score += 20;
  else if (ip.startsWith("10.")) score += 10;
  else if (ip.startsWith("172.")) score += 5;

  if (
    /vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|mihomo|clash|sing-box|meta|tun|tap|zerotier|radmin|hamachi|loopback|bluetooth/.test(
      lower,
    )
  ) {
    score -= 80;
  }
  return score;
}

export function detectNetwork(): NetworkInfo {
  const nets = os.networkInterfaces();
  const lanIps: Array<{ name: string; ip: string; score: number }> = [];
  const tailscaleIps: Array<{ name: string; ip: string }> = [];

  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      const ip = addr.address;
      if (isFakeOrLinkLocal(ip)) continue;

      if (isTailscaleIp(ip) || name.toLowerCase().includes("tailscale")) {
        tailscaleIps.push({ name, ip });
        continue;
      }

      lanIps.push({ name, ip, score: scoreInterface(name, ip) });
    }
  }

  lanIps.sort((a, b) => b.score - a.score);
  const primaryLanIp = lanIps.find((x) => x.score > 0)?.ip ?? lanIps[0]?.ip ?? null;

  return {
    primaryLanIp,
    lanIps,
    tailscaleIps,
  };
}
