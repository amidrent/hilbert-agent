// Loaded only by ExecStartPre. The legacy recovery CLI catches failures and
// reports them via console.error instead of propagating a non-zero exit.
console.error = () => {
  process.stderr.write(
    "Interrupted-turn recovery failed; refusing hub startup\n",
  );
  process.exitCode = 1;
};
