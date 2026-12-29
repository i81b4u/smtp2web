if (process.argv.length !== 3) {
  console.error('Usage: node replay-archive.js <archive.json>');
  process.exitCode = 1;
} else {
  const { replayArchive } = require('./queue');
  replayArchive(process.argv[2]).then(id => {
    console.log(`Queued archive replay as ${id}`);
  }).catch(error => {
    console.error(`Archive replay failed: ${error.message}`);
    process.exitCode = 1;
  });
}
