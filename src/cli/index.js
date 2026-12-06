// Host-side CLI: `botmux fleet-health:status` / `botmux fleet-health:incidents`.
// Reads the plugin service over loopback; never mutates anything.

const port = Number(process.env.BOTMUX_PLUGIN_FLEET_HEALTH_PORT ?? 9360);

async function getJson(path) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5_000) });
    return await res.json();
  } catch (err) {
    return { ok: false, reason: `service_unreachable: ${err?.message ?? err}. Run \`botmux plugin service start fleet-health\`.` };
  }
}

export default {
  'fleet-health:status': {
    description: 'Show fleet health summary from the Health Monitor service.',
    async run() {
      const s = await getJson('/api/state');
      if (!s.ok) return JSON.stringify(s);
      const bots = s.bots.map(b => `  ${b.name.padEnd(10)} ${b.status.padEnd(8)} feishu=${b.ws.state} restarts=${b.restarts} ${b.version ?? ''}`).join('\n');
      return [
        `botmux ${s.binaryVersion ?? '?'} · last check ${s.lastCheckAt ?? '—'} · open incidents ${s.openIncidents}`,
        `sessions: ${Object.entries(s.sessionCounts).map(([k, v]) => `${k}=${v}`).join(' ')}`,
        bots,
      ].join('\n');
    },
  },

  'fleet-health:incidents': {
    description: 'List open incidents (add --all to include resolved ones).',
    async run(ctx) {
      const all = (ctx.args ?? []).includes('--all');
      const r = await getJson(`/api/incidents${all ? '?all=1' : ''}`);
      if (!r.ok) return JSON.stringify(r);
      if (!r.incidents.length) return 'No incidents.';
      return r.incidents.map(i => `[${i.severity}] ${i.kind} ${i.subject} (${i.status}) — ${i.summary}`).join('\n');
    },
  },
};
