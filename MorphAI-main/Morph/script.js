
const menuToggle = document.getElementById("menuToggle");
const navLinks = document.getElementById("navLinks");
const links = document.querySelectorAll(".nav-links a");

// Open and close mobile navigation
menuToggle.addEventListener("click", () => {

    const isOpen = navLinks.classList.toggle("open");

    menuToggle.textContent = isOpen ? "✕" : "☰";

    menuToggle.setAttribute("aria-expanded", isOpen);
});

// Update the active navigation link
links.forEach(link => {

    link.addEventListener("click", () => {

        links.forEach(item => {
            item.classList.remove("active");
        });

        link.classList.add("active");

        // Close mobile menu after selecting a section
        navLinks.classList.remove("open");

        menuToggle.textContent = "☰";

        menuToggle.setAttribute("aria-expanded", "false");
    });

});

// Close the mobile menu using Escape
document.addEventListener("keydown", event => {

    if (event.key === "Escape") {

        navLinks.classList.remove("open");

        menuToggle.textContent = "☰";

        menuToggle.setAttribute("aria-expanded", "false");
    }

});

// Open MorphDocs and MorphWeb workspaces when clicking linked module cards
document.querySelectorAll(".module-card-link[data-href]").forEach(card => {
    const href = card.dataset.href;
    if (!href) return;
    card.addEventListener("click", event => {
        if (event.target.closest("a")) return;
        window.location.href = href;
    });
    card.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            window.location.href = href;
        }
    });
});
