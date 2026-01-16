import { NextRequest, NextResponse } from 'next/server';

const DATA_API = 'https://data-api.polymarket.com';
const GAMMA_API = 'https://gamma-api.polymarket.com';

// Types for Polymarket API responses
interface GammaProfile {
  proxyWallet: string;
  profileImage?: string;
  displayUsernamePublic?: boolean;
  bio?: string;
  pseudonym?: string;
  name?: string;
  xUsername?: string;
  verifiedBadge?: boolean;
}

interface LeaderboardEntry {
  rank: string;
  proxyWallet: string;
  userName?: string;
  vol: number;
  pnl: number;
  profileImage?: string;
  xUsername?: string;
  verifiedBadge?: boolean;
}

interface Position {
  proxyWallet?: string;
  asset: string;
  conditionId: string;
  size: number;
  avgPrice: number;
  initialValue: number;
  currentValue: number;
  cashPnl: number;
  percentPnl: number;
  curPrice: number;
  title: string;
  slug: string;
  outcome: string;
  outcomeIndex: number;
  icon?: string;
  eventSlug?: string;
  redeemable?: boolean;
  totalBought?: number;
  realizedPnl?: number;
}

interface Trade {
  proxyWallet: string;
  side: 'BUY' | 'SELL';
  asset: string;
  conditionId: string;
  size: number;
  price: number;
  timestamp: number;
  title: string;
  slug: string;
  outcome: string;
  outcomeIndex: number;
  icon?: string;
  eventSlug?: string;
  transactionHash?: string;
}

interface Activity {
  type?: string;
  side?: 'BUY' | 'SELL';
  size?: number;
  price?: number;
  timestamp: number;
  title?: string;
  slug?: string;
  outcome?: string;
}

async function fetchWithTimeout(url: string, timeout = 15000): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  
  try {
    const response = await fetch(url, { 
      signal: controller.signal,
      headers: {
        'Accept': 'application/json',
      },
      // Disable caching for fresh data
      cache: 'no-store',
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
}

async function fetchJSON<T>(url: string): Promise<{ data: T | null; error: string | null; status?: number }> {
  try {
    console.log(`Fetching: ${url}`);
    const response = await fetchWithTimeout(url);
    const status = response.status;
    
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      console.error(`API Error ${status}: ${errorText}`);
      return { data: null, error: `HTTP ${status}: ${response.statusText}`, status };
    }
    
    const data = await response.json();
    console.log(`Success: ${url} - ${Array.isArray(data) ? data.length + ' items' : 'object'}`);
    return { data, error: null, status };
  } catch (error) {
    console.error(`Fetch Error: ${url}`, error);
    return { data: null, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const addressOrName = searchParams.get('user');

  if (!addressOrName) {
    return NextResponse.json({ error: 'Missing user parameter' }, { status: 400 });
  }

  const isAddress = addressOrName.startsWith('0x');
  let proxyWallet = addressOrName;
  let inputWallet = addressOrName;

  try {
    // ========================================
    // STEP 1: Resolve the proxy wallet address
    // ========================================
    // The address from Polymarket URL could be either:
    // - The proxyWallet (what the API needs)
    // - The user's EOA/main wallet
    // We need to try the Gamma profiles endpoint first to get the correct proxyWallet
    
    let gammaProfile: GammaProfile | null = null;
    
    if (isAddress) {
      // Try to get profile from Gamma API - this will return the proxyWallet
      // Use the public-profile endpoint with address query parameter
      const gammaResult = await fetchJSON<GammaProfile>(`${GAMMA_API}/public-profile?address=${addressOrName}`);
      
      if (gammaResult.data && gammaResult.data.proxyWallet) {
        gammaProfile = gammaResult.data;
        proxyWallet = gammaResult.data.proxyWallet;
        console.log(`Resolved proxyWallet from Gamma: ${proxyWallet}`);
      } else {
        // The input address might already be the proxy wallet, use it directly
        console.log(`Gamma lookup failed, using input as proxyWallet: ${addressOrName}`);
      }
    }

    // ========================================
    // STEP 2: Get leaderboard data for PnL/Volume
    // ========================================
    let leaderboardProfile: LeaderboardEntry | null = null;
    
    // Try with proxyWallet first
    const leaderboardResult = await fetchJSON<LeaderboardEntry[]>(
      `${DATA_API}/leaderboard?user=${proxyWallet}&timePeriod=ALL`
    );
    
    if (leaderboardResult.data && leaderboardResult.data.length > 0) {
      leaderboardProfile = leaderboardResult.data[0];
      // Update proxyWallet if we got it from leaderboard
      if (leaderboardProfile.proxyWallet) {
        proxyWallet = leaderboardProfile.proxyWallet;
      }
    } else if (isAddress && proxyWallet !== inputWallet) {
      // Try with original input address
      const leaderboardResult2 = await fetchJSON<LeaderboardEntry[]>(
        `${DATA_API}/leaderboard?user=${inputWallet}&timePeriod=ALL`
      );
      if (leaderboardResult2.data && leaderboardResult2.data.length > 0) {
        leaderboardProfile = leaderboardResult2.data[0];
        proxyWallet = leaderboardProfile.proxyWallet || proxyWallet;
      }
    } else if (!isAddress) {
      // Search by username
      const leaderboardResult3 = await fetchJSON<LeaderboardEntry[]>(
        `${DATA_API}/leaderboard?userName=${addressOrName}&timePeriod=ALL`
      );
      if (leaderboardResult3.data && leaderboardResult3.data.length > 0) {
        leaderboardProfile = leaderboardResult3.data[0];
        proxyWallet = leaderboardProfile.proxyWallet;
      }
    }

    console.log(`Final proxyWallet for data queries: ${proxyWallet}`);

    // ========================================
    // STEP 3: Fetch all trader data in parallel
    // ========================================
    const [positionsResult, tradesResult, activityResult] = await Promise.all([
      fetchJSON<Position[]>(`${DATA_API}/positions?user=${proxyWallet}&sizeThreshold=0`),
      fetchJSON<Trade[]>(`${DATA_API}/trades?user=${proxyWallet}&limit=500`),
      fetchJSON<Activity[]>(`${DATA_API}/activity?user=${proxyWallet}&limit=500`),
    ]);

    // ========================================
    // STEP 4: Compile combined profile
    // ========================================
    
    // Calculate PnL from positions if leaderboard data is missing
    let calculatedPnl: number | undefined;
    let calculatedVolume: number | undefined;
    
    if (!leaderboardProfile?.pnl && positionsResult.data && positionsResult.data.length > 0) {
      calculatedPnl = positionsResult.data.reduce((sum, p) => sum + (p.cashPnl || 0), 0);
    }
    
    if (!leaderboardProfile?.vol && tradesResult.data && tradesResult.data.length > 0) {
      calculatedVolume = tradesResult.data.reduce((sum, t) => sum + (t.size * t.price), 0);
    }
    
    const combinedProfile = {
      // From Gamma profile
      proxyWallet: proxyWallet,
      name: gammaProfile?.name || leaderboardProfile?.userName,
      userName: leaderboardProfile?.userName || gammaProfile?.name || gammaProfile?.pseudonym,
      pseudonym: gammaProfile?.pseudonym,
      profileImage: gammaProfile?.profileImage || leaderboardProfile?.profileImage,
      bio: gammaProfile?.bio,
      xUsername: gammaProfile?.xUsername || leaderboardProfile?.xUsername,
      verifiedBadge: gammaProfile?.verifiedBadge || leaderboardProfile?.verifiedBadge,
      // From Leaderboard (or calculated)
      rank: leaderboardProfile?.rank,
      pnl: leaderboardProfile?.pnl ?? calculatedPnl,
      vol: leaderboardProfile?.vol ?? calculatedVolume,
    };

    // ========================================
    // STEP 5: Return compiled response
    // ========================================
    const response = {
      success: true,
      inputAddress: inputWallet,
      walletAddress: proxyWallet,
      profile: combinedProfile,
      positions: positionsResult.data || [],
      trades: tradesResult.data || [],
      activity: activityResult.data || [],
      debug: {
        inputWasAddress: isAddress,
        resolvedProxyWallet: proxyWallet,
        gammaProfileFound: !!gammaProfile,
        leaderboardFound: !!leaderboardProfile,
        positionsCount: positionsResult.data?.length || 0,
        tradesCount: tradesResult.data?.length || 0,
        activityCount: activityResult.data?.length || 0,
      },
      errors: {
        positions: positionsResult.error,
        trades: tradesResult.error,
        activity: activityResult.error,
      },
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('API Error:', error);
    return NextResponse.json(
      { 
        success: false, 
        error: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
