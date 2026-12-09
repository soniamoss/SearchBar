const supabaseClient = window.supabase.createClient(
  window.SEARCHBAR_CONFIG.url,
  window.SEARCHBAR_CONFIG.key
);

const barList = document.querySelector("#bar-list");
const emptyState = document.querySelector("#empty-state");
const searchInput = document.querySelector("#bar-search");
const loadMoreButton = document.querySelector("#load-more");

const BARS_PER_PAGE = 20;

let bars = [];
let visibleBars = [];
let visibleCount = BARS_PER_PAGE;

function escapeHTML(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function createBarCard(bar, index) {
  const card = document.createElement("article");
  card.className = "bar-card";

  const colors = ["purple", "orange", "red", "blue"];
  const symbols = ["✦", "◒", "✺"];

  card.innerHTML = `
    <div class="bar-image ${colors[index % colors.length]}">
      ${symbols[index % symbols.length]}
    </div>

    <div class="bar-card-body">
      <span class="location">
        ${escapeHTML(bar.neighborhood || "San Diego")}
      </span>

      <h2>${escapeHTML(bar.bar_name)}</h2>

     <div class="bar-meta">
        <span class="bar-type">
          ${escapeHTML(bar.type || "Bar type coming soon")}
        </span>

        <span class="bar-music">
          ${escapeHTML(bar.music_type || "Music details coming soon")}
        </span>
      </div>

      <p class="bar-address">
        ${escapeHTML(bar.address || "Address unavailable")}
      </p>

      
    </div>
  `;

  return card;
}

function displayBars(barData) {
  if (!barList) return;

  visibleBars = barData;
  barList.innerHTML = "";
  visibleCount = BARS_PER_PAGE;

  if (visibleBars.length === 0) {
    if (emptyState) {
      emptyState.hidden = false;
    }

    if (loadMoreButton) {
      loadMoreButton.hidden = true;
    }

    return;
  }

  if (emptyState) {
    emptyState.hidden = true;
  }

  renderVisibleBars();
}

function renderVisibleBars() {
  if (!barList) return;

  barList.innerHTML = "";

  const barsToShow = visibleBars.slice(0, visibleCount);

  barsToShow.forEach((bar, index) => {
    barList.appendChild(createBarCard(bar, index));
  });

  if (loadMoreButton) {
    loadMoreButton.hidden = visibleCount >= visibleBars.length;
  }
}

function loadMoreBars() {
  visibleCount += BARS_PER_PAGE;
  renderVisibleBars();
}

async function loadBars() {
  if (barList) {
    barList.innerHTML = "<p>Loading bars...</p>";
  }

  const { data, error } = await supabaseClient
    .from("bars")
    .select("*")
    .order("bar_name");

  if (error) {
    console.error("Error loading bars:", error);

    if (barList) {
      barList.innerHTML =
        "<p>Unable to load bars. Check the browser console for details.</p>";
    }

    return;
  }

  bars = data || [];
  displayBars(bars);
}

function filterBars() {
  const query = (searchInput?.value || "").trim().toLowerCase();

  const filteredBars = bars.filter((bar) => {
    const searchableText = [
      bar.bar_name,
      bar.neighborhood,
      bar.address
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    return searchableText.includes(query);
  });

  displayBars(filteredBars);
}

function setActiveFilter(button) {
  document.querySelectorAll(".filter").forEach((filterButton) => {
    filterButton.classList.remove("active-filter");
  });

  if (button) {
    button.classList.add("active-filter");
  }
}

function filterBy(value, button) {
  setActiveFilter(button);

  if (searchInput) {
    searchInput.value = value;
  }

  const filteredBars = bars.filter((bar) => {
    const searchableText = [
      bar.bar_name,
      bar.neighborhood,
      bar.address
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    return searchableText.includes(value.toLowerCase());
  });

  displayBars(filteredBars);
}

function showAll(button) {
  setActiveFilter(button);

  if (searchInput) {
    searchInput.value = "";
  }

  displayBars(bars);
}

searchInput?.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    filterBars();
  }
});

loadMoreButton?.addEventListener("click", loadMoreBars);

loadBars();