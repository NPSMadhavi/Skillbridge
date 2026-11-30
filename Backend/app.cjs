/**
 * CommonJS bootstrapper for Plesk Phusion Passenger.
 * Required because Backend/package.json uses "type": "module", and Passenger's
 * node-loader.js loads the startup file with CommonJS require().
 * Set "Application Startup File" in Plesk Node.js settings to: app.cjs
 */
import('./index.js').catch((err) => {
  console.error('[PASSENGER BOOTSTRAP ERROR]', err);
  process.exit(1);
});
