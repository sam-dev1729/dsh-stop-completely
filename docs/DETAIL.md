# توقف کامل / Stop completely

در DSH، دکمهٔ «قطع» فقط نوبتِ در حال اجرای همان عامل را لغو می‌کند؛ پیام‌های در صف را نگه می‌دارد و زیرعامل‌ها یا کارهای پس‌زمینه ممکن است به کار خود ادامه دهند. وقتی زیرعامل تمام شود، اعلانش می‌تواند نشست اصلی را دوباره برای همان کار قدیمی بیدار کند.

این افزونه رفتار «قطع» را در سطح پروفایل کامل می‌کند:

- صف پیام‌های نشست اصلی پاک می‌شود.
- زیرعامل‌های شناخته‌شدهٔ آن متوقف و آزاد می‌شوند و اعلان‌های قدیمی‌شان دیگر نمی‌تواند نشست متوقف‌شده را بیدار کند.
- کارهای پس‌زمینه‌ای که مالکشان همان نشست یا زیرعامل‌هایش هستند متوقف می‌شوند.
- تا وقتی پیام تازه‌ای از شما نیامده، بیدارشدن‌های پس‌زمینه برای آن نشست رد می‌شوند. پیام تازهٔ شما مسیر عادی خود را ادامه می‌دهد و اگر هدفی (Goal) فعال بود، منطق خود DSH آن را متوقف/غیرفعال می‌کند.
- کارهای زمان‌بندی‌شدهٔ خود گفتگوی اصلی (Automation tasks) حذف نمی‌شوند؛ فقط کار در حال اجرای گفتگو متوقف می‌شود.

## English

DSH's ordinary Stop aborts only the selected agent's active turn and keeps its queue. Subagents and background jobs have separate owners and can keep running; their later completion notices can wake the conversation for the old task again.

This profile-level plugin makes Stop complete:

- It clears the stopped conversation's pending queue.
- It cancels known descendants and releases their managed activations, and it ignores messages from those old descendant sessions so they cannot wake the stopped conversation.
- It kills background jobs owned by the stopped conversation or its descendants.
- Background wakes for that conversation are rejected until a new human message arrives. The new message proceeds normally; DSH's own goal logic pauses/disarms an active goal.
- Scheduled automation tasks owned by the main conversation are not deleted; only running conversation work is stopped.

Tested against DSH `0.4.0-rc.2`. The plugin is host-only and does not change the chat UI.
