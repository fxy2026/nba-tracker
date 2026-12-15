import { capturePublicFinals } from "./public-finals";

capturePublicFinals(process.argv.slice(2)).then(report => {
  console.log(JSON.stringify(report));
  if (report.status !== "saved") process.exitCode = 1;
}).catch(() => {
  // No untrusted paths, response bodies, filesystem details or credentials.
  console.error("Capture failed. Check YYYY-MM-DD, private output directory, optional NBA game ID and local storage.");
  process.exitCode = 1;
});
