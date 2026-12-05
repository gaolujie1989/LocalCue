export const isYouTube = /^(?:www\.|m\.)?youtube\.com$/.test(location.hostname);

export function findPlayers(): HTMLVideoElement[] {
  if (isYouTube) {
    const main = document.querySelector<HTMLVideoElement>('#movie_player video.html5-main-video, #player video.html5-main-video, video.html5-main-video');
    if (main && main.getBoundingClientRect().width) return [main];
  }

  return Array.from(document.querySelectorAll('video')).filter(video => {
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
  return video.currentSrc;
}

export function isAd(video: HTMLVideoElement) {
  return isYouTube && Boolean(video.closest('.ad-showing, .ad-interrupting'));
}
