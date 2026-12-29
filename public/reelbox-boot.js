(async () => {
        // Check the server-side maintenance flag before rendering any cached or
        // Worker-sourced catalogue into the pre-React boot shell.
        try {
          const maintenanceResponse = await fetch('/api/movies?maintenance=1', { cache: 'no-store' });
          if (!maintenanceResponse.ok) throw new Error('Maintenance status unavailable');
          const maintenanceState = await maintenanceResponse.json();
          if (maintenanceState.enabled === true) {
            document.getElementById('reelbox-boot')?.replaceChildren();
            document.documentElement.classList.add('reelbox-app-ready');
            return;
          }
        } catch {
          // Fail closed until the React gate can show the maintenance fallback.
          document.getElementById('reelbox-boot')?.replaceChildren();
          document.documentElement.classList.add('reelbox-app-ready');
          return;
        }
        const root = document.getElementById('reelbox-boot');
        if (location.pathname !== '/' && location.pathname !== '') {
          root?.remove();
          document.documentElement.classList.add('reelbox-app-ready');
          return;
        }
        const KEY = 'reelbox-home-shelves-v1';
        const CACHE_TIME_KEY = 'reelbox-home-shelves-cached-at-v1';
        const HOME_CACHE_TTL_MS = 2 * 60 * 1000;
        const endpoint = 'https://archive-movie-proxy.2aliishhfaq.workers.dev/catalog?grouped=1&shelfLimit=8&catalogShape=5';
        const isValid = data => data && (
          (Array.isArray(data.shelves) && data.shelves.some(shelf => shelf && typeof shelf.category === 'string' && Array.isArray(shelf.movies) && shelf.movies.some(movie => movie && typeof movie.movie_name === 'string' && typeof movie.movie_link === 'string'))) ||
          (Array.isArray(data.movies) && data.movies.some(movie => movie && typeof movie.movie_name === 'string' && typeof movie.movie_link === 'string'))
        );
        const compactPosters = window.innerWidth <= 620 || navigator.connection?.saveData === true || /(?:slow-2g|2g|3g)/.test(navigator.connection?.effectiveType || '');
        const posterWidth = compactPosters ? 236 : 474;
        const eagerPosterCount = window.innerWidth <= 620 ? 1 : 2;
        const optimizePoster = value => {
          try {
            const url = new URL(value);
            if (url.protocol !== 'https:') return '';
            if (url.hostname === 'i.pinimg.com') url.pathname = url.pathname.replace(/^\/(?:1200x|736x|600x|474x|236x)\//i, '/' + posterWidth + 'x/');
            if (url.hostname === 'res.cloudinary.com' && /\/image\/upload\//i.test(url.pathname)) {
              const dimensions = compactPosters ? 'w_240,h_360' : 'w_480,h_720';
              url.pathname = url.pathname.replace(/\/image\/upload\//i, '/image/upload/c_fill,' + dimensions + ',q_auto,f_auto/');
            }
            return url.toString();
          } catch { return ''; }
        };
        const createBootHeader = () => {
          const header = document.createElement('header');
          header.className = 'reelbox-boot-header';
          const brand = document.createElement('a');
          brand.className = 'reelbox-boot-brand';
          brand.href = '/';
          brand.setAttribute('aria-label', 'ReelBox home');
          const mark = document.createElement('img');
          mark.src = '/branding/reelbox-mark.svg';
          mark.width = 36; mark.height = 36; mark.alt = ''; mark.decoding = 'async';
          const name = document.createElement('span'); name.textContent = 'ReelBox';
          brand.append(mark, name);
          const actions = document.createElement('div');
          actions.className = 'reelbox-boot-actions';
          const search = document.createElement('label');
          search.className = 'reelbox-boot-search';
          const icon = document.createElement('span');
          icon.setAttribute('aria-hidden', 'true');
          icon.textContent = '⌕';
          const input = document.createElement('input');
          input.type = 'search';
          input.placeholder = 'Search movies…';
          input.setAttribute('aria-label', 'Search movies');
          input.autocomplete = 'off';
          input.enterKeyHint = 'search';
          input.value = typeof window.__REELBOX_PENDING_QUERY__ === 'string' ? window.__REELBOX_PENDING_QUERY__ : '';
          input.addEventListener('input', () => {
            window.__REELBOX_PENDING_QUERY__ = input.value;
            window.dispatchEvent(new Event('reelbox:boot-search'));
          });
          search.append(icon, input);
          const admin = document.createElement('a');
          admin.className = 'reelbox-boot-admin';
          admin.href = '/admin';
          admin.textContent = 'ADMIN';
          actions.append(search, admin);
          header.append(brand, actions);
          return header;
        };
        const render = data => {
          if (!root || window.__REELBOX_APP_MOUNTED__ || !isValid(data)) return;
          let sourceShelves = Array.isArray(data.shelves) ? data.shelves : [];
          if (!sourceShelves.length && Array.isArray(data.movies)) {
            const grouped = new Map();
            data.movies.forEach(movie => {
              if (!movie || typeof movie.movie_name !== 'string' || typeof movie.movie_link !== 'string') return;
              const category = typeof movie.category === 'string' && movie.category.trim() ? movie.category.trim() : 'Archive.org';
              const key = category.toLocaleLowerCase('en');
              if (!grouped.has(key)) grouped.set(key, { category, total: 0, movies: [] });
              const shelf = grouped.get(key);
              shelf.total += 1;
              if (shelf.movies.length < 8) shelf.movies.push(movie);
            });
            sourceShelves = [...grouped.values()];
          }
          const shelves = sourceShelves.filter(shelf => shelf && typeof shelf.category === 'string' && Array.isArray(shelf.movies))
            .map(shelf => ({ ...shelf, movies: shelf.movies.filter(movie => movie && typeof movie.movie_name === 'string' && typeof movie.movie_link === 'string').slice(0, 8) }))
            .filter(shelf => shelf.movies.length);
          if (!shelves.length) return;
          root.replaceChildren();
          root.setAttribute('aria-busy', 'false');

          const header = createBootHeader();

          const title = document.createElement('h1');
          title.className = 'reelbox-boot-title';
          title.textContent = 'Browse by category';
          const collection = document.createElement('div');
          collection.className = 'reelbox-boot-shelves';

          shelves.forEach((shelf, shelfIndex) => {
            const section = document.createElement('section');
            section.className = 'reelbox-boot-shelf';
            const heading = document.createElement('div');
            heading.className = 'reelbox-boot-shelf-heading';
            const label = document.createElement('div');
            label.className = 'reelbox-boot-shelf-title';
            const name = document.createElement('h2');
            name.textContent = shelf.category;
            const count = document.createElement('small');
            count.textContent = (Number(shelf.total) || shelf.movies.length) + ' FILMS';
            label.append(name, count);

            const viewAll = document.createElement('button');
            viewAll.type = 'button';
            viewAll.className = 'reelbox-boot-view-all';
            viewAll.textContent = 'VIEW ALL →';
            viewAll.setAttribute('aria-label', 'View all ' + shelf.category + ' movies');
            viewAll.addEventListener('click', () => {
              window.__REELBOX_PENDING_CATEGORY__ = shelf.category;
              window.dispatchEvent(new Event('reelbox:boot-category-selected'));
              viewAll.textContent = 'OPENING…';
            }, { once: true });
            heading.append(label, viewAll);

            const track = document.createElement('div');
            track.className = 'reelbox-boot-track';
            track.setAttribute('role', 'list');
            track.setAttribute('aria-label', shelf.category + ' movies');
            shelf.movies.forEach((movie, index) => {
              const card = document.createElement('button');
              card.type = 'button';
              card.className = 'reelbox-boot-card';
              card.setAttribute('role', 'listitem');
              card.setAttribute('aria-label', 'Open ' + movie.movie_name);
              card.addEventListener('click', () => {
                window.__REELBOX_PENDING_MOVIE__ = movie;
                window.dispatchEvent(new Event('reelbox:boot-movie-selected'));
                const status = document.createElement('small');
                status.textContent = 'OPENING…';
                card.append(status);
              }, { once: true });

              const poster = document.createElement('span');
              poster.className = 'reelbox-boot-poster';
              const image = document.createElement('img');
              image.alt = '';
              image.width = 480;
              image.height = 720;
              image.decoding = 'async';
              image.loading = shelfIndex === 0 && index < eagerPosterCount ? 'eager' : 'lazy';
              if (shelfIndex === 0 && index < 2) image.fetchPriority = 'high';
              image.src = optimizePoster(movie.poster || '');
              poster.append(image);

              const movieTitle = document.createElement('strong');
              movieTitle.textContent = movie.movie_name;
              const movieCategory = document.createElement('small');
              movieCategory.textContent = shelf.category;
              card.append(poster, movieTitle, movieCategory);
              track.append(card);
            });

            section.append(heading, track);
            collection.append(section);
          });
          root.append(header, title, collection);
        };
        let cached = null;
        let cachedAt = 0;
        try {
          const raw = localStorage.getItem(KEY);
          if (raw) cached = JSON.parse(raw);
          cachedAt = Number(localStorage.getItem(CACHE_TIME_KEY)) || 0;
        } catch { /* Storage can be unavailable in private/restricted browsers. */ }
        if (isValid(cached)) {
          window.__REELBOX_HOME_CATALOG__ = cached;
          render(cached);
          const cacheAge = Date.now() - cachedAt;
          if (cachedAt > 0 && cacheAge >= 0 && cacheAge < HOME_CACHE_TTL_MS) {
            // The app consumes this promise through its existing early-home path,
            // avoiding a second Worker request while the browser snapshot is fresh.
            window.__REELBOX_HOME_CATALOG_PROMISE__ = Promise.resolve(cached);
            return;
          }
        } else {
          const header = createBootHeader();
          const title = document.createElement('h1');
          title.className = 'reelbox-boot-title';
          title.textContent = 'Browse films';
          const shelves = document.createElement('div');
          shelves.className = 'reelbox-boot-shelves';
          for (let i = 0; i < 2; i += 1) {
            const section = document.createElement('section');
            section.className = 'reelbox-boot-shelf';
            const heading = document.createElement('div');
            heading.className = 'reelbox-boot-shelf-heading';
            const label = document.createElement('strong');
            label.textContent = i === 0 ? 'Movies' : 'More films';
            heading.append(label);
            const track = document.createElement('div');
            track.className = 'reelbox-boot-track';
            for (let j = 0; j < 4; j += 1) {
              const card = document.createElement('div');
              card.className = 'reelbox-boot-skeleton';
              track.append(card);
            }
            section.append(heading, track);
            shelves.append(section);
          }
          root.append(header, title, shelves);
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timeout = controller && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(5500)
          : null;
        const signal = controller && timeout && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([controller.signal, timeout])
          : (controller ? controller.signal : undefined);
        window.__REELBOX_HOME_CATALOG_PROMISE__ = fetch(endpoint, {
          headers: { Accept: 'application/json' },
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          signal,
        }).then(response => response.ok ? response.json() : null).then(data => {
          if (!isValid(data)) return null;
          window.__REELBOX_HOME_CATALOG__ = data;
          try {
            localStorage.setItem(KEY, JSON.stringify(data));
            localStorage.setItem(CACHE_TIME_KEY, String(Date.now()));
          } catch { /* Cache is optional. */ }
          render(data);
          return data;
        }).catch(() => null);
      })();
