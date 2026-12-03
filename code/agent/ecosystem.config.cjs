/* PM2 설정 — 상주·자동 재시작·로그 회전을 PM2 에 맡긴다.
   실행: pm2 start ecosystem.config.cjs && pm2 save */
module.exports = {
  apps: [{
    name: "todaysconnection-agent",
    script: "src/index.mjs",
    cwd: __dirname,
    exec_mode: "fork",
    instances: 1,
    autorestart: true,
    /* 설정 오류로 즉시 죽는 경우 무한 재시작을 막는다 — 10회 실패하면 멈추고 로그를 남긴다. */
    max_restarts: 10,
    min_uptime: "30s",
    restart_delay: 5000,
    max_memory_restart: "300M",
    time: true,
    out_file: "logs/agent.log",
    error_file: "logs/agent-error.log",
    merge_logs: true,
  }],
};
