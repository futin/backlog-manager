import { render } from '@testing-library/react';

import { Glyph, type GlyphName } from '../../client/src/components/ui/Glyphs';

/**
 * A glyph's markup, rendered into a detached container, for a case that must say WHICH glyph a control draws: `Glyph` carries no name attribute, and
 * `react-dom/server` needs TextEncoder, which jsdom lacks. `size` is the drawn size, since it is part of the markup.
 */
export const glyphSvg = (name: GlyphName, size?: 10 | 14 | 16): string =>
  render(<Glyph name={name} size={size} />, { container: document.createElement('div') }).container.innerHTML;
