import { normalizeText, sha256Hex } from './normalize.js';

function isCjk(codePoint) {
  return (
    (codePoint >= 0x3400 && codePoint <= 0x4dbf)
    || (codePoint >= 0x4e00 && codePoint <= 0x9fff)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
  );
}

export function indexTokens(text) {
  const value = normalizeText(text).toLowerCase();
  const tokens = [];
  const latin = value.match(/[\p{L}\p{N}_]+/gu) ?? [];
  tokens.push(...latin);
  const chars = [...value].filter((char) => isCjk(char.codePointAt(0)));
  for (let i = 0; i < chars.length - 1; i += 1) tokens.push(chars[i] + chars[i + 1]);
  return [...new Set(tokens)].join(' ');
}

function splitByChars(text, maxChars) {
  const chars = [...text];
  const parts = [];
  for (let start = 0; start < chars.length; start += maxChars) {
    parts.push(chars.slice(start, start + maxChars).join(''));
  }
  return parts;
}

/**
 * Deterministic, locator-preserving chunker. Character limits are deliberate:
 * the model tokenizer is an optional dependency and must not control storage.
 */
export function chunkBlocks(blocks, { maxChars = 2400, overlapChars = 240 } = {}) {
  if (!Number.isInteger(maxChars) || maxChars < 200) throw new Error('maxChars must be >= 200');
  if (!Number.isInteger(overlapChars) || overlapChars < 0 || overlapChars >= maxChars) {
    throw new Error('overlapChars must be in [0, maxChars)');
  }

  const normalized = blocks
    .map((block, index) => ({
      ordinal: Number.isInteger(block.ordinal) ? block.ordinal : index,
      blockType: block.blockType ?? 'paragraph',
      text: normalizeText(block.text),
      locator: block.locator ?? {},
    }))
    .filter((block) => block.text.length > 0);

  const units = [];
  for (const block of normalized) {
    if (block.text.length <= maxChars) {
      units.push({ ...block, firstBlock: block.ordinal, lastBlock: block.ordinal });
      continue;
    }
    for (const piece of splitByChars(block.text, maxChars)) {
      units.push({
        ...block,
        text: piece,
        firstBlock: block.ordinal,
        lastBlock: block.ordinal,
      });
    }
  }

  const chunks = [];
  let current = null;
  for (const unit of units) {
    if (!current) {
      current = {
        text: unit.text,
        firstBlock: unit.firstBlock,
        lastBlock: unit.lastBlock,
        locators: [unit.locator],
        pieces: [{ text: unit.text, block: unit.firstBlock, locator: unit.locator }],
      };
      continue;
    }
    if (current.text.length + 1 + unit.text.length <= maxChars) {
      current.text += `\n${unit.text}`;
      current.lastBlock = unit.lastBlock;
      current.locators.push(unit.locator);
      current.pieces.push({ text: unit.text, block: unit.firstBlock, locator: unit.locator });
      continue;
    }
    chunks.push(current);
    const overlap = overlapChars > 0 ? [...current.text].slice(-overlapChars).join('') : '';
    let pieces = [];
    let locators = [unit.locator];
    let firstBlock = unit.firstBlock;
    if (overlap) {
      // The leading overlap text still comes from the previous chunk's blocks.
      // Keep every block that contributes to that suffix so the chunk locator
      // and first_block remain a truthful description of the stored text.
      const overlapStart = [...current.text].length - [...overlap].length;
      let cursor = 0;
      for (const piece of current.pieces) {
        const pieceChars = [...piece.text];
        const start = cursor;
        const end = start + pieceChars.length;
        if (end > overlapStart) {
          const from = Math.max(0, overlapStart - start);
          pieces.push({
            text: pieceChars.slice(from).join(''),
            block: piece.block,
            locator: piece.locator,
          });
        }
        cursor = end + 1;
      }
      if (pieces.length > 0) {
        locators = [...pieces.map((piece) => piece.locator), unit.locator];
        firstBlock = pieces[0].block;
      }
    }
    pieces.push({ text: unit.text, block: unit.firstBlock, locator: unit.locator });
    current = {
      text: overlap ? `${overlap}\n${unit.text}` : unit.text,
      firstBlock,
      lastBlock: unit.lastBlock,
      locators,
      overlapFromPrevious: Boolean(overlap),
      pieces,
    };
  }
  if (current) chunks.push(current);

  return chunks.map((chunk, ordinal) => ({
    ordinal,
    text: chunk.text,
    textSha256: sha256Hex(chunk.text),
    firstBlock: chunk.firstBlock,
    lastBlock: chunk.lastBlock,
    locator: { blocks: chunk.locators, overlapFromPrevious: Boolean(chunk.overlapFromPrevious) },
    tokenCount: indexTokens(chunk.text).split(/\s+/).filter(Boolean).length,
    indexedText: indexTokens(chunk.text),
  }));
}
