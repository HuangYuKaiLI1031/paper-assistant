// Masks keep line icons aligned with their label and intact when a control updates its text.
(() => {
  const paths = {
    fit: "M3 4v16M21 4v16M6 12h12m-9-3-3 3 3 3m6-6 3 3-3 3",
    sliders: "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h5m4 0h9M7 4v4h4V4zM13 10v4h4v-4zM8 16v4h4v-4z",
    library: "M3 4h5v16H3zM8 5h5v15H8zM14 6l4-1 4 14-4 1zM3 9h5m0 7h5",
    save: "M4 3h12l5 5v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM8 3v6h7V3M7 21v-8h10v8",
    history: "M3 4v5h5M3 9a9 9 0 1 1 .4 7M12 7v5l4 2",
    diff: "M8 2H4a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M11 6h9a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM13.5 11h4m-2-2v4m-2 4h4",
    sidebar: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM9 4v16M6 8h.1M6 11h.1",
    columns: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM12 4v16",
    code: "M7 6l-5 6 5 6M17 6l5 6-5 6M14 4l-4 16",
    file: "M6 2h8l5 5v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM14 2v6h5M9 12h6M9 16h4",
    image:
      "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2zM3 17l5-5 4 4 5-6 4 5M8 8a1 1 0 1 1 2 0 1 1 0 1 1-2 0",
    swap: "M3 7h17l-4-4M21 17H4l4 4",
    chat: "M3 6q0-2 2-2h14q2 0 2 2v10q0 2-2 2H9l-6 4zM8 10h8M8 14h5",
    sun: "M7 12a5 5 0 1 1 10 0 5 5 0 1 1-10 0M12 1v2M12 21v2M1 12h2M21 12h2M4 4l1.6 1.6M18.4 18.4L20 20M4 20l1.6-1.6M18.4 5.6L20 4",
    moon: "M20.8 14A9 9 0 1 1 10 3a8 8 0 0 0 10.8 11Z",
    gauge: "M4 19a10 10 0 1 1 16 0zM12 15l5-6M7 11l.8 1M12 7v1",
    copy: "M8 8h13v13H8zM4 15H3V3h12v1",
    folderOpen: "M2 19V5h7l2 3h9v2M2 19l4-8h16l-4 8H2z",
    target: "M20.5 9a9 9 0 1 1-5.5-5.5M16.8 11a5 5 0 1 1-3.8-3.8M12 12l5-5M17 7V4l3-3v3h3l-3 3z",
    book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
    pen: "M4 16L17 3q1-1 2 0l2 2q1 1 0 2L8 20l-5 1zM14 6l4 4M13 21h8",
    tools: "M5 7h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V9q0-2 2-2zM8 7V4h8v3M3 12h18M10 12v2h4v-2",
    search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
    zoom: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6M7 10h6M10 7v6",
    filePlus: "M12 21H5V3h9l5 5v4M14 3v5h5M15 18h7m-3.5-3.5v7",
    folderPlus: "M3 19V5h7l2 3h9v11zM9 13.5h6m-3-3v6",
    upload: "M3 15v5h18v-5M12 15V3M7 8l5-5 5 5",
    trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
    play: "M6 3l14 9-14 9z",
    close: "M6 6l12 12M6 18 18 6",
    terminal: "M4 6l6 6-6 6M12 18h8",
    refresh: "M21 4v6h-6M3 20v-6h6M21 10A9 9 0 0 0 4 8M3 14a9 9 0 0 0 17 2",
    external: "M13 4h7v7M20 4 10 14M9 5H4v15h15v-5",
    review: "M8 5H4v16h16V5h-4M8 3h8v4H8zM8 14l3 3 5-6",
    plus: "M5 12h14M12 5v14",
    pin: "M14 3l7 7-3 1-4 4v4L5 10h4l4-4zM9 15l-6 6",
    summary: "M4 5h16M4 10h10M4 15h6m4 3h7m-3-3 3 3-3 3",
    send: "M3 3l19 9-19 9 3-9zM6 12h8",
    spark: "M10 4Q10 12 2 13q8 1 8 9 1-8 9-9-8-1-9-9zM19 2v6M16 5h6",
    expand: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5M4 4l6 6M20 4l-6 6M4 20l6-6M20 20l-6-6",
    eye: "M2 12s3.8-7 10-7 10 7 10 7-3.8 7-10 7-10-7-10-7zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
    bulb: "M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V18h6v-1.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2z",
  };
  const icons = document.createElement("style");
  icons.textContent = Object.entries(paths)
    .map(([name, d]) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
      return `:root{--icon-${name}:url("data:image/svg+xml,${encodeURIComponent(svg)}")} [data-icon="${name}"]{--icon:var(--icon-${name})}`;
    })
    .join("\n");
  document.head.append(icons);
})();
