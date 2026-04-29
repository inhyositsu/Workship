// PVE control wrapper — LXC worker backend(Phase 0.5)
//
// Workship 的 worker 是 LXC container,不是 VM。共用 PVE host kernel,
// cold start 3-5s(比 VM 的 30-60s 快一個量級),disk 走 PVE local-lvm
// 但 base template 共享,per-CT 只存 delta。
//
// Workship VM 本身仍然是 VM(一直開、要 full systemd + NFS server),
// 這個模組只管 worker 的 LXC,不碰 Workship VM 自己。
//
// 操作走 ssh 到 PVE host,下 `pct` 指令(跟 `qm` 同 philosophy)。
//
// Runtime 設定(從 `settings` 表讀):
//   pve_host              e.g. root@192.168.0.179
//   pve_template_id       worker-base CT template ID(未填則 mock spawn)
//   workship_base_url     worker 開機後用這個 URL callback 回 Workship
//
// Env 注入:LXC 不走 cloud-init,用 `pct push` 把 env file 塞進 CT 的
// /etc/workship-task.env,template 內的 systemd unit 用 EnvironmentFile 讀。
// 流程:pct clone → pct push env → pct start → 開機 systemd 讀 env → 跑
// workship-bootstrap.sh。

const { spawn: cpSpawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const path = require('node:path');
const { getSetting } = require('./settings');
const { db } = require('./db');

const pExecFile = promisify(execFile);

const SSH_KEY = process.env.WORKSHIP_SSH_KEY
              || path.join(os.homedir(), '.ssh/workship_pve');
const SSH_OPTS = [
  '-i', SSH_KEY,
  '-o', 'StrictHostKeyChecking=accept-new',
  '-o', `UserKnownHostsFile=${path.join(os.homedir(), '.ssh/known_hosts')}`,
  '-o', 'ConnectTimeout=15',
  '-o', 'BatchMode=yes',
];
const ROOTFS_ROOT_OWNER = '100000:100000';
const ROOTFS_WORKER_OWNER = '101000:101000';

function pveHost() { return getSetting('pve_host', ''); }

function rootfsOwnerForPath(p, explicitOwner = null) {
  if (explicitOwner) return explicitOwner;
  return String(p || '').startsWith('/home/worker/') ? ROOTFS_WORKER_OWNER : ROOTFS_ROOT_OWNER;
}

function configured() {
  return !!(pveHost() && getSetting('pve_template_id', ''));
}

// Shell-quote an argv item so ssh's remote shell (which receives the
// whole command as one space-joined string) doesn't interpret special
// chars like parens, quotes, $, ;, etc. inside the content.
function shellQuote(arg) {
  const s = String(arg);
  if (s === '') return "''";
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// Run a shell command on the PVE host via ssh. Returns stdout.
async function sshRun(argv, opts = {}) {
  const host = pveHost();
  if (!host) throw new Error('pve_host not configured');
  try {
    const quoted = argv.map(shellQuote);
    const { stdout } = await pExecFile(
      'ssh',
      [...SSH_OPTS, host, ...quoted],
      { timeout: opts.timeoutMs || 60_000, maxBuffer: opts.maxBuffer || 32 * 1024 * 1024 },
    );
    return stdout;
  } catch (err) {
    const e = new Error(
      `ssh ${argv.join(' ')} → exit ${err.code ?? '?'}: ${err.stderr?.trim() || err.message}`,
    );
    e.stderr = err.stderr;
    e.stdout = err.stdout;
    throw e;
  }
}

async function pct(...args) {
  return (await sshRun(['pct', ...args])).trim();
}

async function pvesh(...args) {
  return (await sshRun(['pvesh', ...args])).trim();
}

// Pipe `content` into a remote file via ssh `tee`. Used for writing the
// env file onto the PVE host before we `pct push` it into the CT.
function sshWriteFile(remotePath, content) {
  return new Promise((resolve, reject) => {
    const child = cpSpawn(
      'ssh',
      [...SSH_OPTS, pveHost(), 'tee', remotePath, '>/dev/null'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`sshWriteFile exit ${code}: ${stderr.trim()}`));
    });
    child.on('error', reject);
    child.stdin.end(content);
  });
}

async function sshRemove(remotePath) {
  await sshRun(['rm', '-f', remotePath]).catch(() => { /* best-effort */ });
}

function envFileContent(task) {
  const baseUrl = getSetting('workship_base_url', 'http://127.0.0.1:3000');
  return `WORKSHIP_URL=${baseUrl}
TASK_ID=${task.id}
TASK_TOKEN=${task.token}
`;
}

function envFileContentFromMap(entries) {
  const baseUrl = getSetting('workship_base_url', 'http://127.0.0.1:3000');
  let out;
  if (entries instanceof Map || Array.isArray(entries)) {
    out = new Map(entries);
  } else if (entries && typeof entries === 'object') {
    out = new Map(Object.entries(entries));
  } else {
    out = new Map();
  }
  out.set('WORKSHIP_URL', out.get('WORKSHIP_URL') || baseUrl);
  return Array.from(out.entries()).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
}

async function writeRootfsFiles(ctid, files) {
  const mountRoot = `/var/lib/lxc/${ctid}/rootfs`;
  await pct('mount', ctid);
  try {
    for (const f of files || []) {
      if (!f || !f.path) continue;
      const p = String(f.path || '').trim();
      if (!p.startsWith('/')) continue;
      const dir = path.posix.dirname(p);
      const owner = rootfsOwnerForPath(p, f.owner);
      if (dir && dir !== '/') {
        await sshRun(['mkdir', '-p', `${mountRoot}${dir}`]);
        if (dir.startsWith('/home/worker/')) {
          await sshRun(['chown', owner, `${mountRoot}${dir}`]);
        }
      }
      await sshWriteFile(`${mountRoot}${p}`, String(f.content || ''));
      if (f.mode) {
        await sshRun(['chmod', String(f.mode), `${mountRoot}${p}`]);
      }
      await sshRun(['chown', owner, `${mountRoot}${p}`]);
    }
  } finally {
    await pct('unmount', ctid).catch(() => { /* best-effort */ });
  }
}

function normalizeLiveCommand(raw) {
  const v = String(raw || '').trim();
  return v || 'bash';
}

function commandToShell(argv) {
  const items = Array.isArray(argv)
    ? argv.map((part) => String(part)).filter(Boolean)
    : [normalizeLiveCommand(argv)];
  return items.length > 0 ? items.map(shellQuote).join(' ') : 'bash';
}

function liveSessionIdSuffix(rawId) {
  return String(rawId || '').replace(/[^a-zA-Z0-9-]/g, '').replace(/^(?:live-)+/, '').slice(0, 8);
}

function liveTmuxSessionName(sessionId, fallback) {
  const suffix = liveSessionIdSuffix(sessionId);
  return suffix ? `live-${suffix}` : fallback || 'live';
}

// ── Public API ──────────────────────────────────────────────────────────

async function spawn(task) {
  if (!configured()) {
    console.warn('[pve] pve_host / pve_template_id 未設,mock 回假 CTID');
    return String(300 + Math.floor(Math.random() * 700));
  }

  const template = getSetting('pve_template_id');
  const ctid = (await pvesh('get', '/cluster/nextid')).replace(/"/g, '');
  const shortId = task.id.slice(0, 8);
  console.log(`[pve] spawn task=${shortId} ctid=${ctid} from template=${template}`);

  // 1. Clone CT template(LXC 保留 base rootfs,delta 寫新 volume)
  await pct('clone', template, ctid, '--hostname', `ws-${shortId}`, '--full', '1');

  // 2. Mount CT rootfs on PVE host(pct push 只對 running CT,避開限制
  //    用 pct mount 把 rootfs 掛到 /var/lib/lxc/<ctid>/rootfs,host-side
  //    直接寫 env 後 unmount)。
  await pct('mount', ctid);
  try {
    const envPath = `/var/lib/lxc/${ctid}/rootfs/etc/workship-task.env`;
    await sshWriteFile(envPath, envFileContent(task));
    await sshRun(['chown', '100000:100000', envPath]);
    await sshRun(['chmod', '0600', envPath]);
  } finally {
    await pct('unmount', ctid).catch(() => { /* best-effort */ });
  }

  // 2b. Bind-mount assets AFTER rootfs write. Must be after unmount because
  //     pct mount does a 'read-only check' on all --mpN sources and fails
  //     on our ro NFS mount (`read-only check failed: Permission denied`).
  //     Setting mp flags after the rootfs-write phase sidesteps that check.
  const mounts = JSON.parse(task.mounts_json || '[]');
  const nfsBase = getSetting('workship_nfs_base', '/home/workship/.workship/exports');
  const pveMountPoint = getSetting('pve_nfs_mount_point', '/mnt/workship-exports');
  let mpIdx = 0;
  for (const m of mounts) {
    const name = typeof m === 'string' ? m : m.name;
    if (!name) continue;
    const asset = db.prepare('SELECT host_path FROM assets WHERE name = ?').get(name);
    if (!asset) {
      console.warn(`[pve] asset ${name} not registered, skipping mount`);
      continue;
    }
    let rel = asset.host_path;
    if (rel.startsWith(nfsBase + '/')) rel = rel.slice(nfsBase.length + 1);
    else if (rel === nfsBase) rel = '';
    const hostSrc = rel ? `${pveMountPoint}/${rel}` : pveMountPoint;
    const containerMp = `/home/worker/Dev/${name}`;
    await pct('set', ctid, `--mp${mpIdx}`, `${hostSrc},mp=${containerMp},ro=1`);
    console.log(`[pve] ${ctid} mp${mpIdx}: ${hostSrc} -> ${containerMp}`);
    mpIdx += 1;
  }

  // 3. Start CT;template 裡的 systemd unit 會讀 /etc/workship-task.env
  //    然後跑 workship-bootstrap.sh。
  await pct('start', ctid);

  return ctid;
}

async function stop(ctid) {
  if (!configured() || !ctid) return;
  try {
    // pct shutdown 等待 30s graceful,timeout 用 --timeout
    await pct('shutdown', ctid, '--timeout', '30');
  } catch (err) {
    const msg = (err.stderr || err.message || '').toLowerCase();
    if (/not running|does not exist|no such/.test(msg)) return;
    console.warn(`[pve] shutdown CT ${ctid} 失敗,嘗試 hard stop:`, msg);
    try { await pct('stop', ctid); } catch { /* best-effort */ }
  }
}

async function start(ctid) {
  if (!configured() || !ctid) return;
  await pct('start', ctid);
}

// Spawn a long-lived interactive session CT (no task row coupling):
// - clone from template
// - inject provided auth/runner files directly into rootfs
// - start CT
// - run `tmux new-session` with backend CLI
async function spawnLiveAgent({
  id,
  env = {},
  authFiles = [],
  backendCommand = 'bash',
  sessionName = 'live',
  exactSessionName = false,
  mounts = [],
}) {
  if (!configured()) {
    console.warn('[pve] pve_host / pve_template_id 未設, mock 回假 CTID');
    return String(300 + Math.floor(Math.random() * 700));
  }

  const template = getSetting('pve_template_id');
  const ctid = (await pvesh('get', '/cluster/nextid')).replace(/"/g, '');
  const shortId = String(id || ctid).slice(0, 8);
  console.log(`[pve] spawn live-agent id=${shortId} ctid=${ctid} from template=${template}`);
  let vmCloned = false;
  try {
    await pct('clone', template, ctid, '--hostname', `ws-live-${shortId}`, '--full', '1');
    vmCloned = true;

    // Optional rootfs file injection: env + auth material. Keep in sync with
    // mount/unmount lifecycle used by existing task spawn.
    const rootfsFiles = [
      {
        path: '/etc/workship-live-agent.env',
        content: envFileContentFromMap(env),
        mode: '0600',
      },
      ...(authFiles || []),
    ].filter((f) => f && f.path && typeof f.content === 'string');

    if (rootfsFiles.length > 0) {
      await writeRootfsFiles(ctid, rootfsFiles);
    }

    // Keep the existing assets mount behavior for consistency with task CTs.
    let mpIdx = 0;
    for (const m of mounts || []) {
      const name = typeof m === 'string' ? m : m.name;
      if (!name) continue;
      const asset = db.prepare('SELECT host_path FROM assets WHERE name = ?').get(name);
      if (!asset) {
        console.warn(`[pve] live-agent asset ${name} not registered, skipping mount`);
        continue;
      }
      const nfsBase = getSetting('workship_nfs_base', '/home/workship/.workship/exports');
      const pveMountPoint = getSetting('pve_nfs_mount_point', '/mnt/workship-exports');
      let rel = asset.host_path;
      if (rel.startsWith(nfsBase + '/')) rel = rel.slice(nfsBase.length + 1);
      else if (rel === nfsBase) rel = '';
      const hostSrc = rel ? `${pveMountPoint}/${rel}` : pveMountPoint;
      const containerMp = `/home/worker/Dev/${name}`;
      await pct('set', ctid, `--mp${mpIdx}`, `${hostSrc},mp=${containerMp},ro=1`);
      console.log(`[pve] live-agent ${ctid} mp${mpIdx}: ${hostSrc} -> ${containerMp}`);
      mpIdx += 1;
    }

    await pct('start', ctid);

    const cli = Array.isArray(backendCommand)
      ? backendCommand.map((part) => String(part)).filter(Boolean)
      : [normalizeLiveCommand(backendCommand)];
    await pct('exec', ctid, '--',
      'sudo', '-u', 'worker', '-H',
      'tmux', 'new-session', '-d', '-s',
      exactSessionName ? String(sessionName || id || 'live') : liveTmuxSessionName(sessionName),
      '--',
      ...(cli.length > 0 ? cli : ['bash']),
    );

    return ctid;
  } catch (err) {
    if (!vmCloned) {
      throw err;
    }
    const cleanupMessage = [];
    try {
      await destroy(ctid);
    } catch (cleanupErr) {
      cleanupMessage.push(`cleanup destroy failed: ${cleanupErr.message}`);
    }
    if (cleanupMessage.length > 0) {
      throw new Error(`${err.message} (${cleanupMessage.join('; ')})`);
    }
    throw err;
  }
}

async function spawnMainAgent(spec = {}) {
  const command = commandToShell(spec.backendCommand);
  return spawnLiveAgent({
    ...spec,
    exactSessionName: true,
    backendCommand: [
      'bash',
      '-lc',
      `set -a; [ ! -f /etc/workship-live-agent.env ] || . /etc/workship-live-agent.env; set +a; exec ${command}`,
    ],
  });
}

// Returns true iff `pct status <ctid>` reports 'status: running'.
// Used by dispatcher.parkVMs to decide whether CT-side files can still be
// read before parking. Once a CT is stopped, `pct exec` cannot read logs or
// refreshed auth files.
async function isRunning(ctid) {
  if (!configured() || !ctid) return false;
  try {
    const out = await pct('status', ctid);
    return /status:\s*running/i.test(out);
  } catch {
    return false;
  }
}

async function destroy(ctid) {
  if (!configured() || !ctid) return;
  try { await pct('stop', ctid); } catch { /* may already be stopped */ }
  try {
    await pct('destroy', ctid, '--purge');
  } catch (err) {
    // CT already gone (config missing) 視同 destroy 成功,避免 cleanup loop
    // 一直重試,且可能誤殺同 CTID 被其他 task 複用的 CT。
    const msg = (err.stderr || err.message || '').toLowerCase();
    if (msg.includes('does not exist') || msg.includes('configuration file')) {
      console.warn(`[pve] destroy ${ctid}: config already gone, treating as success`);
      return;
    }
    throw err;
  }
}

// SSH_KEY / SSH_OPTS / pveHost exported so admin_pty_ws.js can build its
// own ssh argv for node-pty (needs pty-backed stdio, can't go through the
// promisified execFile path above).
module.exports = { spawn, stop, start, destroy, pct, isRunning,
                   spawnLiveAgent, spawnMainAgent, envFileContentFromMap, writeRootfsFiles, normalizeLiveCommand,
                   liveSessionIdSuffix, liveTmuxSessionName,
                   rootfsOwnerForPath,
                   SSH_KEY, SSH_OPTS, pveHost };
