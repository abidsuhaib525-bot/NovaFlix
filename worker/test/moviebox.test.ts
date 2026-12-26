import { describe, expect, it } from 'vitest';
import {
  movieBoxCaptionsToOptions, movieBoxDetailsToMediaDetails, movieBoxResourcesToReleases,
  movieBoxSearchToCatalog,
} from '../src/moviebox';

describe('MovieBox response adapters', () => {
  it('maps nested search results, years, posters, media types and deduplicates IDs', () => {
    expect(movieBoxSearchToCatalog({data:{results:[{subjects:[
      {subjectId:'12',title:'Inception',subjectType:1,releaseDate:'2010-07-16',cover:{url:'https://img.example.com/a.jpg'}},
      {subjectId:12,title:'Duplicate',subjectType:1},
      {subjectId:'34',title:'Series',subjectType:2,year:'2008',season:5},
      {title:'Missing ID'},
    ]}]}})).toEqual([
      {id:{provider:'moviebox',value:'12'},title:'Inception',media_type:'movie',year:'2010',poster_url:'https://img.example.com/a.jpg',season_count:null},
      {id:{provider:'moviebox',value:'34'},title:'Series',media_type:'series',year:'2008',poster_url:null,season_count:5},
    ]);
  });

  it('maps movie and series details including seasons, episodes, dubs and duration', () => {
    expect(movieBoxDetailsToMediaDetails({data:{subject:{
      subjectId:'500',title:'Money Heist',subjectType:2,releaseDate:'2017',description:'A story',
      imdbRatingValue:'8.2',duration:10140,genre:['Crime','Drama'],
      cover:{url:'https://img.example.com/poster.jpg'},
      seasons:{seasons:[{se:1,maxEp:2},{se:2,episodeNumbers:[1,3]}]},
      dubs:[{subjectId:'500',lanName:'Spanish',title:'Original'},{subjectId:501,lanName:'English'}],
    }}})).toMatchObject({
      id:{provider:'moviebox',value:'500'},title:'Money Heist',media_type:'series',year:'2017',
      description:'A story',imdb_rating:'8.2',duration:'169m',genres:['Crime','Drama'],
      seasons:[{number:1,episodes:[{season:1,number:1},{season:1,number:2}]},{number:2,episodes:[{season:2,number:1},{season:2,number:3}]}],
      dubs:[{subject_id:'500',language:'Spanish',label:'Original'},{subject_id:'501',language:'English',label:'English'}],
    });
  });

  it('filters unsafe, deprecated and duplicate resource links', () => {
    expect(movieBoxResourcesToReleases({list:[
      {resourceId:'1',fileName:'Film 1080p',resolution:1080,resourceLink:'https://cdn.example.com/film.mp4',size:'12345'},
      {resourceId:'2',fileName:'Adaptive',resourceLink:'https://cdn.example.com/master.m3u8'},
      {resourceId:'3',fileName:'Insecure',resourceLink:'http://cdn.example.com/a.mp4'},
      {resourceId:'4',fileName:'Notice',resourceLink:'https://cdn.example.com/notice.mp4'},
      {resourceId:'1',fileName:'Duplicate',resourceLink:'https://cdn.example.com/other.mp4'},
    ]})).toMatchObject([
      {filename:'Film 1080p',quality:'1080p',size_bytes:12345,mirrors:[{direct_file:true}]},
      {filename:'Adaptive',mirrors:[{direct_file:false}]},
    ]);
  });

  it('filters tiny, invalid and duplicate subtitle entries', () => {
    expect(movieBoxCaptionsToOptions({extCaptions:[
      {url:'https://subs.example.com/a.srt',lanName:'English',size:1000},
      {url:'https://subs.example.com/a.srt',lanName:'English',size:1000},
      {url:'https://subs.example.com/tiny.srt',lanName:'French',size:20},
      {url:'https://subs.example.com/unknown.srt',lanName:'in',size:0},
      {url:'http://subs.example.com/b.srt',lanName:'Hindi',size:1000},
    ]})).toEqual([{name:'English',url:'https://subs.example.com/a.srt'}]);
  });

  it('returns null for malformed details and releases', () => {
    expect(movieBoxDetailsToMediaDetails({title:'No ID'})).toBeNull();
    expect(movieBoxResourcesToReleases({list:[{resourceLink:'javascript:alert(1)'}]})).toEqual([]);
  });
});
