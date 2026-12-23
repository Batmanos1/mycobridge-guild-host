'use strict';

// Stand-in for Sporax's site-api.js (the MycoRealm website's linking). Guild bots never have it: always off.
const enabled = () => false;
const handles = () => false;
function handle(req, res) {
  res.writeHead(404);
  res.end();
}

module.exports = { enabled, handles, handle };
