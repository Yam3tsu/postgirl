# Third-party notices

Postgirl's project license is [GPL-3.0-only](LICENSE). The following table lists the license identifiers recorded for direct dependencies in [package-lock.json](package-lock.json). Use [package.json](package.json) for the runtime and development dependency lists.

| Use | Package | Declared license |
| --- | --- | --- |
| Runtime | `@grpc/grpc-js`, `@grpc/proto-loader`, `@modelcontextprotocol/client`, `pdfjs-dist` | Apache-2.0 |
| Runtime | `ajv`, `chai`, `graphql`, `js-yaml`, `mqtt`, `undici`, `ws` | MIT |
| Runtime | `tough-cookie` | BSD-3-Clause |
| Development, tests and packaging | `@electron/asar`, `@eslint/js`, `aedes`, `electron`, `electron-builder`, `eslint`, `globals`, `jsdom` | MIT |

For a specific installation, run `npm ls --all` to inspect the installed tree. Transitive and platform-specific packages have their own terms. Consult their manifests and accompanying license and notice files under `node_modules/`. Check this table when updating dependencies.

The desktop distribution includes Electron and Chromium. The Linux directory build contains `LICENSE.electron.txt` and `LICENSES.chromium.html` beside the executable. PDF rendering uses the locally installed PDF.js distribution, including its supporting data. Keep the corresponding notices with release artifacts.

Postgirl's application logo is [renderer/postgirl.png](renderer/postgirl.png). The interface also uses inline SVG and system fonts. The screenshots in this repository show Postgirl with example data.
