const port = Number(process.env.BOTMUX_PLUGIN_FLEET_HEALTH_PORT ?? 9360);

export default {
  mode: 'auto',
  port,
  pm2: {
    script: './service/server.js',
    env: {
      PORT: String(port),
    },
    autorestart: true,
  },
  urls({ host }) {
    return {
      openUrl: `http://${host}:${port}/api/state`,
      healthUrl: `http://${host}:${port}/health`,
    };
  },
};
