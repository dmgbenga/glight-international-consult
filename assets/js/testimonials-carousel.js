'use strict';

function setupTestimonialCarousel() {
  document.querySelectorAll('[data-testimonial-carousel]').forEach((carousel) => {
    const track = carousel.querySelector('[data-testimonial-track]');
    const slides = Array.from(carousel.querySelectorAll('[data-testimonial-slide]'));
    const controls = carousel.querySelector('[data-testimonial-controls]');
    const previous = carousel.querySelector('[data-testimonial-prev]');
    const next = carousel.querySelector('[data-testimonial-next]');
    const dotsContainer = carousel.querySelector('[data-testimonial-dots]');
    const status = carousel.querySelector('[data-testimonial-status]');
    if (!track || slides.length < 2 || !controls || !previous || !next || !dotsContainer || !status) return;

    let activeIndex = 0;
    const dots = slides.map((slide, index) => {
      slide.setAttribute('role', 'group');
      slide.setAttribute('aria-roledescription', 'slide');
      slide.setAttribute('aria-label', `Slide ${index + 1} of ${slides.length}`);

      const dot = document.createElement('button');
      dot.className = 'testimonial-dot';
      dot.type = 'button';
      dot.setAttribute('aria-label', `Show testimonial ${index + 1}`);
      dot.setAttribute('aria-current', 'false');
      dot.addEventListener('click', () => showSlide(index));
      dotsContainer.append(dot);
      return dot;
    });

    function showSlide(index) {
      activeIndex = (index + slides.length) % slides.length;
      track.style.transform = `translateX(-${activeIndex * 100}%)`;
      slides.forEach((slide, slideIndex) => {
        slide.setAttribute('aria-hidden', String(slideIndex !== activeIndex));
      });
      dots.forEach((dot, dotIndex) => {
        dot.setAttribute('aria-current', String(dotIndex === activeIndex));
      });
      status.textContent = `Testimonial ${activeIndex + 1} of ${slides.length}`;
    }

    previous.addEventListener('click', () => showSlide(activeIndex - 1));
    next.addEventListener('click', () => showSlide(activeIndex + 1));
    carousel.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        showSlide(activeIndex - 1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        showSlide(activeIndex + 1);
      }
    });

    carousel.classList.add('is-enhanced');
    controls.hidden = false;
    showSlide(activeIndex);
  });
}

setupTestimonialCarousel();
