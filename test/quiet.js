// Switch for test browsers: call audio over WebRTC on this computer normally announces its
// address with mDNS (UDP port 5353) on the local network, which makes a firewall ask about it.
module.exports = '--disable-features=WebRtcHideLocalIpsWithMdns';
