const isBilibili = /^(?:www\.|m\.|player\.)?bilibili\.com$/.test(location.hostname);
const isYouTube = /^(?:www\.|m\.)?youtube\.com$/.test(location.hostname);

export function findPlayers(): HTMLVideoElement[] {
  if (isYouTube) {
    const main = document.querySelector<HTMLVideoElement>('#movie_player video.html5-main-video, #player video.html5-main-video, video.html5-main-video');
    if (main && main.getBoundingClientRect().width) return [main];
  }

  const players = visiblePlayers(document.querySelectorAll('video'));
  if (isBilibili) {
    const main = players.filter(video => video.closest('#bilibili-player, #bofqi, .bpx-player-container'));
    if (main.length) return main;
  }
  return players;
}

function visiblePlayers(videos: NodeListOf<HTMLVideoElement>) {
  return Array.from(videos).filter(video => {
    const rect = video.getBoundingClientRect();
    return rect.width >= 120 && rect.height >= 70 && rect.bottom > 0 && rect.top < innerHeight &&
      rect.right > 0 && rect.left < innerWidth && getComputedStyle(video).visibility === 'visible';
  }).sort((a, b) => Number(a.paused) - Number(b.paused) || b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
}

export function playerIdentity(video: HTMLVideoElement) {
  if (isYouTube) {
    const id = new URL(location.href).searchParams.get('v');
    return id ?? location.pathname;
  }
  if (isBilibili) {
    const page = new URL(location.href);
    const part = page.searchParams.get('p') ?? page.searchParams.get('page') ?? '1';
    const videoId = page.searchParams.get('bvid') ?? page.searchParams.get('aid') ?? '';
    return JSON.stringify([page.pathname, videoId, part, video.currentSrc]);
  }
  return video.currentSrc;
}

export function isAd(video: HTMLVideoElement) {
  return isYouTube && Boolean(video.closest('.ad-showing, .ad-interrupting'));
}
