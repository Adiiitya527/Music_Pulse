import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  // Relative asset URLs: the same build works at the site root (dev, preview) and under a
  // sub-path such as https://<user>.github.io/Music_Pulse/ on GitHub Pages, worker chunk included.
  base: './',
  devtools: {
    // Remove this `apply` property to enable devtools for build as well
    apply: 'serve',
  },
  worker: {
    format: 'es',
  },
})
