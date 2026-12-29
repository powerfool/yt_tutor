// Local PostCSS config — deliberately empty.
//
// Tailwind is compiled by the @tailwindcss/vite plugin (see vite.config.ts).
// Without a config here, Vite walks up and picks up the web app's
// /postcss.config.mjs, which requires @tailwindcss/postcss from the repo root —
// a dependency this package doesn't install, so `npm run build` fails in a fresh
// clone. The Firefox build pins its own config the same way.
export default {
  plugins: {},
};
