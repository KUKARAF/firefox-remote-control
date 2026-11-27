// SPDX-License-Identifier: AGPL-3.0-or-later

/** Map of imageId -> {data, mimeType} that evicts the oldest entries beyond its limits. */
export class ImageStore extends Map {
  constructor({ maxEntries = 40, maxChars = 48 * 1024 * 1024 } = {}) {
    super();
    this.maxEntries = maxEntries;
    this.maxChars = maxChars;
  }

  set(id, image) {
    super.delete(id);
    super.set(id, image);
    let total = 0;
    for (const v of this.values()) total += v?.data?.length ?? 0;
    // The newest entry is always kept, even if it alone exceeds the size limit.
    while (this.size > 1 && (this.size > this.maxEntries || total > this.maxChars)) {
      const oldest = this.keys().next().value;
      total -= this.get(oldest)?.data?.length ?? 0;
      super.delete(oldest);
    }
    return this;
  }
}
