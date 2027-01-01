// Switches for every test browser, so a test doesn't disturb the computer it runs on:
//   ...require('./quiet')
// Call audio over WebRTC on this computer normally announces its address with mDNS (UDP port 5353)
// on the local network, which makes a firewall ask about it. The speakers and the microphone are
// never opened (sound still runs inside the page; --mute-audio would keep the speakers awake).
module.exports = ['--disable-features=WebRtcHideLocalIpsWithMdns', '--disable-audio-output', '--disable-audio-input'];
