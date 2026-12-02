import { runProcess } from './process.mjs';

const EXISTING_CONTAINER = 'supabase_db_bharde-local';
const EXISTING_VOLUME = 'supabase_db_bharde-local';
const EXISTING_NETWORK = 'supabase_network_bharde-local';
const APPROVED_TAG = 'supabase/postgres:15.20.0.004';

function assertExactResourceName(name, kind) {
  if (!name || name.includes('\n') || name.includes('\r')) {
    throw new Error(`Unsafe ${kind} resource name`);
  }
}

async function dockerJson(args) {
  const result = await runProcess('docker', args, { timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    const error = (result.stderr || result.stdout).trim();
    throw new Error(`docker ${args.join(' ')} failed: ${error}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`docker ${args.join(' ')} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function inspectResource(type, name) {
  try {
    const value = await dockerJson(['inspect', '--type', type, name]);
    return Array.isArray(value) ? value[0] ?? null : value;
  } catch (error) {
    if (/No such (container|volume|network|object)|not found/i.test(String(error))) return null;
    throw error;
  }
}

export class DockerAdapter {
  constructor(resourceNames, labels) {
    this.resourceNames = resourceNames;
    this.labels = labels;
    this.createdIdentity = null;
  }

  async captureBaseline() {
    const container = await inspectResource('container', EXISTING_CONTAINER);
    if (!container) throw new Error(`Missing baseline container ${EXISTING_CONTAINER}`);
    const mounts = (container.Mounts ?? []).map((mount) => ({
      type: mount.Type,
      name: mount.Name ?? null,
      source: mount.Source,
      destination: mount.Destination,
      rw: mount.RW,
    }));
    const volumeNames = mounts.filter((mount) => mount.type === 'volume').map((mount) => mount.name);
    if (volumeNames.length !== 1 || volumeNames[0] !== EXISTING_VOLUME) {
      throw new Error(`Baseline container mount is ambiguous or does not match ${EXISTING_VOLUME}`);
    }
    const volume = await inspectResource('volume', EXISTING_VOLUME);
    if (!volume) throw new Error(`Missing baseline volume ${EXISTING_VOLUME}`);
    const network = await inspectResource('network', EXISTING_NETWORK);
    if (!network) throw new Error(`Missing baseline network ${EXISTING_NETWORK}`);
    const networkAttachments = container.NetworkSettings?.Networks ?? {};
    if (!Object.prototype.hasOwnProperty.call(networkAttachments, EXISTING_NETWORK)) {
      throw new Error(`Baseline container is not attached to ${EXISTING_NETWORK}`);
    }
    return {
      container: {
        id: container.Id,
        name: container.Name?.replace(/^\//, ''),
        imageId: container.Image,
        state: {
          status: container.State?.Status ?? null,
          running: container.State?.Running ?? null,
          paused: container.State?.Paused ?? null,
          restarting: container.State?.Restarting ?? null,
          oomKilled: container.State?.OOMKilled ?? null,
          dead: container.State?.Dead ?? null,
          pid: container.State?.Pid ?? null,
          exitCode: container.State?.ExitCode ?? null,
          startedAt: container.State?.StartedAt ?? null,
          finishedAt: container.State?.FinishedAt ?? null,
        },
        labels: container.Config?.Labels ?? {},
        mounts,
        networks: networkAttachments,
      },
      volume: {
        id: volume.Id ?? null,
        name: volume.Name,
        labels: volume.Labels ?? {},
        mountpoint: volume.Mountpoint,
        options: volume.Options ?? {},
      },
      network: {
        id: network.Id,
        name: network.Name,
        labels: network.Labels ?? {},
        scope: network.Scope,
      },
    };
  }

  async verifyNoNamedResourceCollisions() {
    for (const [kind, name] of [
      ['container', this.resourceNames.container],
      ['volume', this.resourceNames.volume],
      ['network', this.resourceNames.network],
    ]) {
      assertExactResourceName(name, kind);
      if ([EXISTING_CONTAINER, EXISTING_VOLUME, EXISTING_NETWORK].includes(name)) {
        throw new Error(`Generated resource name collides with bharde-local: ${name}`);
      }
      const found = await inspectResource(kind, name);
      if (found) throw new Error(`Preflight collision: ${kind} ${name} already exists`);
    }
  }

  async verifyLocalImage({ tag, approvedImageId, approvedImageDigest }) {
    if (tag !== APPROVED_TAG) throw new Error(`Unapproved image tag: ${tag}`);
    const inspected = await dockerJson(['image', 'inspect', '--format', '{{json .}}', tag]);
    const image = Array.isArray(inspected) ? inspected[0] : inspected;
    if (!image || !image.Id || image.Id !== approvedImageId) {
      throw new Error('Local image ID is missing or does not match the approved image ID');
    }
    const repoDigests = image.RepoDigests ?? [];
    if (!repoDigests.includes(`${tag.split('@')[0]}@${approvedImageDigest}`)) {
      const alsoApproved = repoDigests.some((digest) => digest.endsWith(`@${approvedImageDigest}`));
      if (!alsoApproved) throw new Error('Local image digest is missing or does not match the approved digest');
    }
    if (!(image.RepoTags ?? []).includes(tag)) {
      throw new Error(`Approved tag ${tag} is absent from the local image`);
    }
    return { imageId: image.Id, repoDigests, repoTags: image.RepoTags };
  }

  async createResources(postgresPassword) {
    if (!postgresPassword || String(postgresPassword).length < 16) {
      throw new Error('Disposable Postgres password is required');
    }
    const labelArgs = Object.entries(this.labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);

    let result = await runProcess('docker', ['volume', 'create', ...labelArgs, this.resourceNames.volume], { timeoutMs: 30_000 });
    if (result.exitCode !== 0) throw new Error(`Volume creation failed: ${result.stderr || result.stdout}`);
    const volumeBefore = await inspectResource('volume', this.resourceNames.volume);
    if (!volumeBefore) throw new Error(`Volume disappeared immediately after creation: ${this.resourceNames.volume}`);

    result = await runProcess('docker', ['network', 'create', ...labelArgs, this.resourceNames.network], { timeoutMs: 30_000 });
    if (result.exitCode !== 0) throw new Error(`Network creation failed: ${result.stderr || result.stdout}`);
    const networkBefore = await inspectResource('network', this.resourceNames.network);
    if (!networkBefore) throw new Error(`Network disappeared immediately after creation: ${this.resourceNames.network}`);

    const args = [
      'run', '-d',
      '--name', this.resourceNames.container,
      ...labelArgs,
      '--network', this.resourceNames.network,
      '--mount', `type=volume,source=${this.resourceNames.volume},target=/var/lib/postgresql/data`,
      '--publish', '127.0.0.1::5432',
      '--env', `POSTGRES_PASSWORD=${postgresPassword}`,
      '--env', 'POSTGRES_DB=postgres',
      '--env', 'POSTGRES_USER=supabase_admin',
      APPROVED_TAG,
    ];
    result = await runProcess('docker', args, { timeoutMs: 120_000 });
    if (result.exitCode !== 0) throw new Error(`Container startup failed: ${result.stderr || result.stdout}`);

    const containerBefore = await inspectResource('container', this.resourceNames.container);
    if (!containerBefore) throw new Error(`Container disappeared immediately after creation: ${this.resourceNames.container}`);
    const volumeAfter = await inspectResource('volume', this.resourceNames.volume);
    const networkAfter = await inspectResource('network', this.resourceNames.network);
    if (!volumeAfter || !networkAfter) throw new Error('One or more disposable resources disappeared immediately after creation');

    const mounts = (containerBefore.Mounts ?? []).map((mount) => ({
      type: mount.Type,
      name: mount.Name ?? null,
      source: mount.Source,
      destination: mount.Destination,
      rw: mount.RW,
    }));
    const matchingMount = mounts.find((mount) =>
      mount.type === 'volume'
      && mount.name === this.resourceNames.volume
      && mount.destination === '/var/lib/postgresql/data',
    );
    if (!matchingMount) throw new Error('Disposable container lacks the exact recorded volume mount');

    const networks = containerBefore.NetworkSettings?.Networks ?? {};
    const networkNames = Object.keys(networks).sort();
    if (networkNames.length !== 1 || networkNames[0] !== this.resourceNames.network) {
      throw new Error('Disposable container has an unexpected network attachment set');
    }
    if (networkNames.includes(EXISTING_NETWORK)) {
      throw new Error('Disposable container is attached to bharde-local network');
    }
    if (!networks[this.resourceNames.network]?.NetworkID
      || networks[this.resourceNames.network].NetworkID !== networkAfter.Id) {
      throw new Error('Disposable container network attachment does not match the created network ID');
    }

    const labels = containerBefore.Config?.Labels ?? {};
    for (const [key, value] of Object.entries(this.labels)) {
      if (labels[key] !== value) throw new Error(`Disposable container label mismatch: ${key}`);
    }

    this.createdIdentity = {
      container: {
        id: containerBefore.Id,
        name: containerBefore.Name?.replace(/^\//, ''),
        imageId: containerBefore.Image,
        labels,
        mounts,
        networkNames,
        networks,
      },
      volume: {
        id: volumeAfter.Id ?? null,
        name: volumeAfter.Name,
        mountpoint: volumeAfter.Mountpoint,
        labels: volumeAfter.Labels ?? {},
      },
      network: {
        id: networkAfter.Id,
        name: networkAfter.Name,
        labels: networkAfter.Labels ?? {},
      },
    };
  }

  async startDisposableContainer() {
    // The container is started by createResources(). This stage exists so bootstrap
    // and migration ordering are explicit in the controller/report.
  }

  async waitForInitdb({ password }) {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const inspect = await inspectResource('container', this.resourceNames.container);
      if (!inspect) throw new Error('Disposable container disappeared during bootstrap');
      if (inspect.State?.Running === false) {
        const exitCode = inspect.State?.ExitCode ?? 'unknown';
        throw new Error(`Disposable container exited during bootstrap (exitCode=${exitCode})`);
      }
      const health = inspect.State?.Health?.Status;
      if (health === 'unhealthy') throw new Error('Disposable container reported unhealthy during bootstrap');
      const ready = await runProcess('docker', [
        'exec',
        '-e', `PGPASSWORD=${password}`,
        this.resourceNames.container,
        'psql', '-X', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres',
        '-v', 'ON_ERROR_STOP=1', '-Atc', 'SELECT 1',
      ], { timeoutMs: 10_000 });
      if (ready.exitCode === 0 && ready.stdout.trim() === '1') {
        await this.verifyActualPort();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('Timed out waiting for disposable database initialization');
  }

  async verifyActualPort() {
    const container = await inspectResource('container', this.resourceNames.container);
    const ports = container?.NetworkSettings?.Ports ?? {};
    const bindings = ports['5432/tcp'] ?? null;
    if (!Array.isArray(bindings) || bindings.length !== 1) {
      throw new Error('Published PostgreSQL port is missing or ambiguous');
    }
    const binding = bindings[0];
    const portNum = Number(binding.HostPort);
    if (
      binding.HostIp !== '127.0.0.1'
      || !/^[1-9][0-9]{0,4}$/.test(String(binding.HostPort))
      || !Number.isInteger(portNum)
      || portNum < 1
      || portNum > 65535
    ) {
      throw new Error(`Unsafe PostgreSQL port binding: ${binding.HostIp}:${binding.HostPort}`);
    }
    for (const [portProto, entries] of Object.entries(ports)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (entry?.HostIp && entry.HostIp !== '127.0.0.1') {
          throw new Error(`Unexpected non-loopback port binding on ${portProto}: ${entry.HostIp}:${entry.HostPort}`);
        }
      }
    }
    return binding;
  }

  async verifyBootstrap(psql) {
    const checks = [
      ['role_anon', "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon')"],
      ['role_authenticated', "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated')"],
      ['role_service_role', "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role')"],
      ['role_authenticator', "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticator')"],
      ['auth_schema', "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='auth')"],
      ['auth_users', "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='auth' AND table_name='users')"],
      ['auth_uid', "SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='auth' AND p.proname='uid')"],
      ['extensions_schema', "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='extensions')"],
      ['pgcrypto', "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname='pgcrypto')"],
    ];
    const results = {};
    for (const [name, sql] of checks) {
      const result = await psql.query(sql);
      if (result.exitCode !== 0 || result.stdout.trim() !== 't') {
        const detail = result.error ?? (result.stderr.trim() || result.stdout.trim() || '(no output)');
        throw new Error(`Bootstrap prerequisite failed: ${name} (exitCode=${result.exitCode ?? 'unknown'}, detail=${detail})`);
      }
      results[name] = true;
    }
    return results;
  }

  async snapshotDisposableResources() {
    const container = await inspectResource('container', this.resourceNames.container);
    const volume = await inspectResource('volume', this.resourceNames.volume);
    const network = await inspectResource('network', this.resourceNames.network);
    if (!container || !volume || !network) throw new Error('Disposable resource inventory is incomplete');
    return { container, volume, network };
  }

  async teardownAfterExactIdentityChecks(baseline) {
    if (!this.createdIdentity) throw new Error('Refusing teardown: disposable creation identity was never recorded');
    const snapshot = await this.snapshotDisposableResources();
    if (snapshot.container.Id !== this.createdIdentity.container.id) throw new Error('Disposable container immutable ID changed');
    if ((snapshot.container.Name?.replace(/^\//, '') ?? '') !== this.resourceNames.container) throw new Error('Disposable container name mismatch');
    if (snapshot.container.Image !== this.createdIdentity.container.imageId) throw new Error('Disposable container image identity changed');
    for (const [key, value] of Object.entries(this.labels)) {
      if ((snapshot.container.Config?.Labels ?? {})[key] !== value) throw new Error(`Disposable container label mismatch: ${key}`);
      if ((snapshot.volume.Labels ?? {})[key] !== value) throw new Error(`Disposable volume label mismatch: ${key}`);
      if ((snapshot.network.Labels ?? {})[key] !== value) throw new Error(`Disposable network label mismatch: ${key}`);
    }
    if (snapshot.volume.Id && snapshot.volume.Id !== this.createdIdentity.volume.id) throw new Error('Disposable volume immutable ID changed');
    if (snapshot.volume.Name !== this.resourceNames.volume || snapshot.volume.Name !== this.createdIdentity.volume.name) throw new Error('Disposable volume name mismatch');
    if (snapshot.network.Id !== this.createdIdentity.network.id) throw new Error('Disposable network immutable ID changed');
    if (snapshot.network.Name !== this.resourceNames.network || snapshot.network.Name !== this.createdIdentity.network.name) throw new Error('Disposable network name mismatch');

    const mounts = (snapshot.container.Mounts ?? []).map((mount) => ({
      type: mount.Type,
      name: mount.Name ?? null,
      source: mount.Source,
      destination: mount.Destination,
      rw: mount.RW,
    }));
    if (JSON.stringify(mounts) !== JSON.stringify(this.createdIdentity.container.mounts)) {
      throw new Error('Disposable container mount identity changed');
    }
    const networks = snapshot.container.NetworkSettings?.Networks ?? {};
    const networkNames = Object.keys(networks).sort();
    if (JSON.stringify(networkNames) !== JSON.stringify(this.createdIdentity.container.networkNames)) {
      throw new Error('Disposable container network attachment set changed');
    }
    if (networkNames.includes(EXISTING_NETWORK)) throw new Error('Refusing teardown: disposable container is attached to bharde-local network');
    if (!networks[this.resourceNames.network]
      || networks[this.resourceNames.network].NetworkID !== snapshot.network.Id
      || networks[this.resourceNames.network].NetworkID !== this.createdIdentity.network.id) {
      throw new Error('Disposable container network attachment ID changed');
    }
    if ([EXISTING_CONTAINER, EXISTING_VOLUME, EXISTING_NETWORK].includes(this.resourceNames.container)
      || [EXISTING_CONTAINER, EXISTING_VOLUME, EXISTING_NETWORK].includes(this.resourceNames.volume)
      || [EXISTING_CONTAINER, EXISTING_VOLUME, EXISTING_NETWORK].includes(this.resourceNames.network)) {
      throw new Error('Refusing teardown because generated identity collides with bharde-local');
    }

    let result = await runProcess('docker', ['rm', '-f', snapshot.container.Id], { timeoutMs: 30_000 });
    if (result.exitCode !== 0) throw new Error(`Exact-ID container removal failed: ${result.stderr || result.stdout}`);
    result = await runProcess('docker', ['network', 'rm', snapshot.network.Id], { timeoutMs: 30_000 });
    if (result.exitCode !== 0) throw new Error(`Exact-ID network removal failed: ${result.stderr || result.stdout}`);
    result = await runProcess('docker', ['volume', 'rm', snapshot.volume.Id ?? snapshot.volume.Name], { timeoutMs: 30_000 });
    if (result.exitCode !== 0) throw new Error(`Exact-ID volume removal failed: ${result.stderr || result.stdout}`);

    for (const [kind, name] of [
      ['container', this.resourceNames.container],
      ['network', this.resourceNames.network],
      ['volume', this.resourceNames.volume],
    ]) {
      if (await inspectResource(kind, name)) throw new Error(`Teardown did not remove ${kind} ${name}`);
    }

    const after = await this.captureBaseline();
    const beforeJson = JSON.stringify(baseline);
    const afterJson = JSON.stringify(after);
    if (beforeJson !== afterJson) throw new Error('bharde-local baseline changed after teardown');
  }
}
