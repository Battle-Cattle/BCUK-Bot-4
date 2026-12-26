/**
 * CSS lint (`npm run lint:css`, #1357): Stylelint's recommended set, which reports mistakes (unknown
 * properties and values, duplicates, syntax errors) and leaves formatting alone.
 */
export default {
  extends: 'stylelint-config-recommended',
  rules: {
    // public/style.css is grouped by page and component, not sorted by specificity; satisfying this
    // rule would mean reordering rules across sections, which risks changing what wins the cascade.
    'no-descending-specificity': null,
  },
};
