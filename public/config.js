// Where the song service lives, when not on this origin.
//
// Same reasoning as above: song_service/app.py runs ACE-Step and the lyric model
// on this machine's GPU and answers CORS, so the deployed page asks it directly
// at http://127.0.0.1:8090 instead of depending on a tunnel address that changes
// every time it restarts. Set this only to point at a service somewhere else
// (no trailing slash):
//
//   window.SONG_API = 'https://songs.example.com';
//
window.SONG_API = 'http://127.0.0.1:8090';
