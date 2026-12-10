module.exports = {
  apps: [{
    name: 'malonex-pairing',
    script: 'server.js',
    interpreter: 'node',
    instances: 1,
    autorestart: true,
    watch: false,
    max_memory_restart: '500M',
    merge_logs: false,
    env: {
      NODE_ENV: 'production'
    }
  }]
};
