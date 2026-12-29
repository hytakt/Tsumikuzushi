const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Node.js 22.13 以上が必要です（現在 ${process.versions.node}）。https://nodejs.org/ から更新してください。`);
  process.exit(1);
}

const { main } = await import('./server.mjs');
await main(process.argv.slice(2));
